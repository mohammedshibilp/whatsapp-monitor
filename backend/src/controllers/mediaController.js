const fs = require('fs');
const MediaService = require('../services/media/mediaService');
const MediaModel = require('../models/mediaModel');
const { createMediaTicket } = require('../middleware/authMiddleware');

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

MediaController.parseByteRange = parseByteRange;

module.exports = MediaController;
