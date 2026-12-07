const fs = require('fs');
const MediaService = require('../services/media/mediaService');
const MediaModel = require('../models/mediaModel');
const { createMediaTicket } = require('../middleware/authMiddleware');
const { getMediaStorageProvider } = require('../services/media/mediaStorageProvider');
const AudioTranscodeService = require('../services/media/audioTranscodeService');

/**
 * RFC 7233 single byte range. Returns { start, end } (inclusive), 'unsatisfiable' for a valid-looking range
 * outside the file, or null when the header should be ignored (no bytes= unit, or multiple ranges).
 * Supports "bytes=S-E", "bytes=S-" (open end, what Safari/iOS audio sends first) and "bytes=-N" (suffix).
 */
function parseByteRange(header, fileSize) {
  const match = /^\s*bytes=(\d*)-(\d*)\s*$/i.exec(String(header));
  if (!match) return null;
  const [, rawStart, rawEnd] = match;
  if (rawStart === '' && rawEnd === '') return null;
  if (fileSize <= 0) return 'unsatisfiable';

  let start;
  let end;
  if (rawStart === '') {
    // Suffix: last N bytes
    const suffix = parseInt(rawEnd, 10);
    if (suffix === 0) return 'unsatisfiable';
    start = Math.max(0, fileSize - suffix);
    end = fileSize - 1;
  } else {
    start = parseInt(rawStart, 10);
    end = rawEnd === '' ? fileSize - 1 : Math.min(parseInt(rawEnd, 10), fileSize - 1);
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start >= fileSize || start > end) {
    return 'unsatisfiable';
  }
  return { start, end };
}

class MediaController {
  /**
   * POST /api/media/:mediaId/ticket
   * Issues a short-lived (5 min), single-media scoped access ticket for browser streaming
   */
  static async issueTicket(req, res, next) {
    try {
      const { mediaId } = req.params;
      const record = await MediaModel.findById(mediaId);

      if (!record) {
        return res.status(404).json({
          success: false,
          message: 'Media attachment not found.',
        });
      }

      if (record.revoked_at) {
        return res.status(404).json({ success: false, message: 'Media attachment not found.' });
      }

      const ticket = createMediaTicket(mediaId, req.user);

      return res.status(200).json({
        success: true,
        mediaId,
        ticket,
        expiresInSeconds: 300, // 5 minutes
      });
    } catch (err) {
      next(err);
    }
  }

  /**
   * GET /api/media/:mediaId
   * Streams private media attachment to authenticated admin with Range support
   */
  static async getMedia(req, res, next) {
    try {
      const { mediaId } = req.params;
      const media = await MediaService.getMediaForStreaming(mediaId);

      if (!media) {
        // Check if metadata exists even if physical file is pending retrieval or unavailable
        const record = await MediaModel.findById(mediaId);
        if (record && !record.revoked_at) {
          return res.status(404).json({
            success: false,
            code: 'MEDIA_UNAVAILABLE',
            status: 'unavailable',
            message: 'Media attachment file is unavailable or expired.',
            data: {
              id: record.id,
              file_name: record.file_name,
              mime_type: record.mime_type,
            },
          });
        }
        return res.status(404).json({
          success: false,
          message: 'Media attachment not found.',
        });
      }

      // Browser-compatible voice-note variant (AAC/M4A). The original object is never changed.
      if (req.query.variant === 'aac' && AudioTranscodeService.needsTranscode(media.record.mime_type)) {
        return MediaController._redirectAacVariant(req, res, media);
      }

      // Object storage (R2): already authorized by the ticket/header middleware. Redirect to a short-lived signed URL;
      // the browser sends its Range header to R2 directly, so audio and video seeking keeps working.
      if (media.provider === 'r2') {
        const signedUrl = await MediaService.signedUrlFor(media);
        console.log(`[AUDIT] Media signed URL issued: ${mediaId} by admin [${req.user?.id || 'authorized'}]`);
        res.setHeader('Cache-Control', 'private, no-store');
        return res.redirect(302, signedUrl);
      }

      const { record, fullPath } = media;
      const stat = fs.statSync(fullPath);
      const fileSize = stat.size;
      const range = req.headers.range;

      // Safe Audit Logging (No secrets, no tokens, no sensitive parameters logged)
      console.log(`[AUDIT] Media stream accessed: ${mediaId} by admin [${req.user?.id || 'authorized'}]`);

      const parsed = range ? parseByteRange(range, fileSize) : null;
      if (parsed === 'unsatisfiable') {
        res.setHeader('Content-Range', `bytes */${fileSize}`);
        return res.status(416).json({ success: false, message: 'Requested range not satisfiable' });
      }

      if (parsed) {
        const { start, end } = parsed;
        const chunksize = end - start + 1;
        const fileStream = fs.createReadStream(fullPath, { start, end });
        res.writeHead(206, {
          'Content-Range': `bytes ${start}-${end}/${fileSize}`,
          'Accept-Ranges': 'bytes',
          'Content-Length': chunksize,
          'Content-Type': record.mime_type || 'application/octet-stream',
          'Content-Disposition': `inline; filename="${record.file_name}"`,
          'Cache-Control': 'private, max-age=86400',
        });
        fileStream.on('error', (err) => next(err));
        return fileStream.pipe(res);
      }

      res.writeHead(200, {
        'Content-Length': fileSize,
        'Accept-Ranges': 'bytes',
        'Content-Type': record.mime_type || 'application/octet-stream',
        'Content-Disposition': `inline; filename="${record.file_name}"`,
        'Cache-Control': 'private, max-age=86400',
      });

      const stream = fs.createReadStream(fullPath);
      stream.on('error', (err) => next(err));
      stream.pipe(res);
    } catch (err) {
      next(err);
    }
  }
}

/**
 * Redirects to a signed URL of the AAC/M4A variant, creating it once if needed. Errors are reported with
 * codes the frontend uses to decide between retrying and showing the audio as unavailable.
 */
MediaController._redirectAacVariant = async function redirectAacVariant(req, res, media) {
  const mediaId = media.record.id;
  if (media.provider !== 'r2') {
    return res.status(415).json({ success: false, code: 'AUDIO_VARIANT_UNSUPPORTED', message: 'Audio variant is not available for this attachment.' });
  }
  try {
    const key = await AudioTranscodeService.ensureAacVariant({
      mediaId,
      storage: getMediaStorageProvider(),
      storageKey: media.storageKey,
    });
    const baseName = String(media.record.file_name || 'voice').replace(/\.[^.]*$/, '') || 'voice';
    const signedUrl = await MediaService.signedUrlForKey(key, { contentType: 'audio/mp4', fileName: `${baseName}.m4a` });
    console.log(`[AUDIT] Media AAC variant issued: ${mediaId} by admin [${req.user?.id || 'authorized'}]`);
    res.setHeader('Cache-Control', 'private, no-store');
    return res.redirect(302, signedUrl);
  } catch (err) {
    if (err.code === 'TRANSCODE_BUSY') {
      res.setHeader('Retry-After', '5');
      return res.status(503).json({ success: false, code: 'AUDIO_TRANSCODE_BUSY', message: 'Audio conversion is busy. Try again shortly.' });
    }
    if (err.code === 'TRANSCODE_UNAVAILABLE') {
      return res.status(503).json({ success: false, code: 'AUDIO_TRANSCODE_UNAVAILABLE', message: 'Audio conversion is not available on this server.' });
    }
    if (err.code === 'TRANSCODE_FAILED') {
      return res.status(422).json({ success: false, code: 'AUDIO_TRANSCODE_FAILED', message: 'This voice note could not be converted.' });
    }
    console.warn(`[MediaController] AAC variant error for ${mediaId} (code=${err.code || 'error'})`);
    return res.status(503).json({ success: false, code: 'AUDIO_TRANSCODE_UNAVAILABLE', message: 'Audio conversion is temporarily unavailable.' });
  }
};

MediaController.parseByteRange = parseByteRange;

module.exports = MediaController;
