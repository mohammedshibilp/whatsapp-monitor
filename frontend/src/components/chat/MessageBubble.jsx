import React, { useState, useEffect, useRef } from 'react';

// Media IDs that recently failed to load (ticket error, 404 or image error). Bubbles that remount, for example
// when scrolling back, read this instead of requesting a new ticket and hitting the same 404 again.
const MEDIA_FAILURE_TTL_MS = 60 * 1000;
const mediaFailures = new Map(); // mediaId -> expiresAt
const hasRecentMediaFailure = (mediaId) => {
  const expiresAt = mediaFailures.get(mediaId);
  if (!expiresAt) return false;
  if (expiresAt <= Date.now()) {
    mediaFailures.delete(mediaId);
    return false;
  }
  return true;
};
const recordMediaFailure = (mediaId) => {
  if (!mediaId) return;
  mediaFailures.set(mediaId, Date.now() + MEDIA_FAILURE_TTL_MS);
};
import {
  CheckCheck,
  FileText,
  Image as ImageIcon,
  Video as VideoIcon,
  Music,
  MapPin,
  User,
  Download,
  AlertCircle,
  Smile,
} from 'lucide-react';
import { mediaAPI } from '../../services/api';

// Display-only guard: a participant "name" made of digits is a phone/LID, never shown as a name
const PHONE_LIKE_NAME_RE = /^\+?[\d\s()().-]{6,}$/;

/** False only when the browser reports it cannot play this MIME type (for example Ogg/Opus on some iOS versions). */
function canPlayAudioType(mimeType) {
  try {
    const probe = document.createElement('audio');
    return probe.canPlayType(mimeType || 'audio/mpeg') !== '';
  } catch {
    return true;
  }
}

function MessageBubble({ message, repName, customerName, isGroup = false, onOpenMedia }) {
  const isOutgoing = message.direction === 'outgoing';
  const participantName =
    message.participant_name && !PHONE_LIKE_NAME_RE.test(message.participant_name) ? message.participant_name : null;
  const type = (message.message_type || 'text').toLowerCase();
  const hasMedia = Boolean(message.media_id);
  const needsInlineMedia = hasMedia && ['image', 'sticker', 'video', 'audio'].includes(type);
  // Server-derived state (media_state): available | pending | failed | unavailable. Live SSE updates use media_status.
  const mediaState = message.media_state || null;
  // Browsers that cannot play the stored format (Ogg/Opus on iOS Safari) get the server-made AAC/M4A copy
  const needsAacVariant = type === 'audio' && !canPlayAudioType(message.media_mime_type);
  const isMediaPending =
    (mediaState === 'pending' || Boolean(message.media_file_path?.startsWith('pending_'))) &&
    message.media_status !== 'ready';
  const isMediaFailed =
    message.media_status === 'failed' || mediaState === 'failed' || mediaState === 'unavailable';

  const containerRef = useRef(null);
  const [isVisible, setIsVisible] = useState(!needsInlineMedia);
  const [mediaUrl, setMediaUrl] = useState(null);
  const [mediaError, setMediaError] = useState(isMediaFailed);

  // Lazy-observe media bubbles so offscreen attachments don't hammer ticket/media endpoints
  useEffect(() => {
    if (!needsInlineMedia || isVisible) return;
    if (typeof IntersectionObserver === 'undefined' || !containerRef.current) {
      setIsVisible(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setIsVisible(true);
          observer.disconnect();
        }
      },
      { rootMargin: '250px' }
    );
    observer.observe(containerRef.current);
    return () => observer.disconnect();
  }, [needsInlineMedia, isVisible]);

  useEffect(() => {
    if (isMediaFailed) {
      setMediaError(true);
      setMediaUrl(null);
      return;
    }
    if (!needsInlineMedia || !message.media_id || !isVisible || isMediaPending) {
      if (!isMediaPending && !needsInlineMedia) {
        setMediaUrl(null);
        setMediaError(false);
      }
      return;
    }

    // A confirmed ready event (SSE media_ready) supersedes any earlier 404 recorded while the file was still downloading.
    if (message.media_status === 'ready') {
      mediaFailures.delete(message.media_id);
    }

    // Known-unavailable or recently failed media: do not request a ticket again.
    if (hasRecentMediaFailure(message.media_id)) {
      setMediaUrl(null);
      setMediaError(true);
      return;
    }

    let isSubscribed = true;
    setMediaError(false);

    mediaAPI
      .getTicket(message.media_id)
      .then((res) => {
        if (isSubscribed && res?.ticket) {
          setMediaUrl(mediaAPI.getUrl(message.media_id, res.ticket, needsAacVariant ? 'aac' : null));
        } else if (isSubscribed) {
          recordMediaFailure(message.media_id);
          setMediaError(true);
        }
      })
      .catch(() => {
        recordMediaFailure(message.media_id);
        if (isSubscribed) {
          setMediaError(true);
        }
      });

    return () => {
      isSubscribed = false;
    };
  }, [needsInlineMedia, message.media_id, message.media_status, isVisible, isMediaPending, isMediaFailed, needsAacVariant]);

  // An image/video/audio element that fails to load is recorded so remounts do not repeat the 404.
  const handleMediaElementError = () => {
    recordMediaFailure(message.media_id);
    setMediaError(true);
  };

  // Formatted time (e.g. 2:15 PM)
  const formattedTime = message.message_timestamp
    ? new Date(message.message_timestamp).toLocaleTimeString([], {
        hour: '2-digit',
        minute: '2-digit',
      })
    : '';

  return (
    <div ref={containerRef} className={`flex w-full ${isOutgoing ? 'justify-end' : 'justify-start'} animate-fadeIn`}>
      <div
        className={`max-w-[85%] sm:max-w-[70%] md:max-w-[65%] rounded-xl px-3.5 py-2.5 shadow-2xs text-xs relative ${
          isOutgoing
            ? 'bg-[#D9FDD3] text-gray-900 rounded-tr-none border border-emerald-100/60'
            : 'bg-white text-gray-900 rounded-tl-none border border-gray-200/70'
        }`}
      >
        {/* Sender identification label */}
        <div className="flex items-center justify-between gap-3 text-[10px] font-bold mb-1">
          <span className={isOutgoing ? 'text-emerald-800' : 'text-blue-800'}>
            {isOutgoing
              ? (repName || 'Sales Representative')
              : (participantName || (isGroup ? 'Unknown number' : customerName || 'Customer'))}
          </span>

          {type !== 'text' && (
            <span className="uppercase text-[9px] bg-black/5 px-1.5 py-0.5 rounded font-mono text-gray-600">
              {type}
            </span>
          )}
        </div>

        {/* Message Content by Type */}
        {type === 'text' && (
          <p className="leading-relaxed whitespace-pre-wrap text-gray-900 break-words">
            {message.message_text || ''}
          </p>
        )}

        {(type === 'image' || type === 'sticker') && (
          <div className="space-y-1.5">
            {hasMedia ? (
              <div
                onClick={() =>
                  onOpenMedia &&
                  onOpenMedia({
                    mediaId: message.media_id,
                    fileName: message.media_file_name || 'image.jpg',
                    mimeType: message.media_mime_type || 'image/jpeg',
                  })
                }
                className="relative cursor-pointer group rounded-lg overflow-hidden border border-gray-200 bg-gray-100 max-h-56 flex items-center justify-center"
              >
                {mediaUrl && !mediaError && !isMediaPending ? (
                  <img
                    src={mediaUrl}
                    alt="WhatsApp Image Attachment"
                    loading="lazy"
                    className="w-full h-auto object-cover group-hover:scale-102 transition-transform duration-200"
                    onError={handleMediaElementError}
                  />
                ) : (
                  <div className="flex flex-col items-center justify-center p-6 text-gray-400 gap-1">
                    <ImageIcon className="w-8 h-8" />
                    <span className="text-[10px]">
                      {mediaError ? 'Image unavailable' : isMediaPending ? 'Pending media download...' : 'Loading preview...'}
                    </span>
                  </div>
                )}
              </div>
            ) : (
              <div className="p-3 bg-black/5 rounded-lg flex items-center gap-2 text-gray-600 text-[11px]">
                <ImageIcon className="w-4 h-4 text-emerald-700 shrink-0" />
                <span>[Image Attachment]</span>
              </div>
            )}
            {message.message_text && message.message_text !== '[Image Attachment]' && message.message_text !== '[Sticker]' && (
              <p className="leading-relaxed text-gray-900 break-words">{message.message_text}</p>
            )}
          </div>
        )}

        {type === 'video' && (
          <div className="space-y-1.5">
            {hasMedia && mediaUrl && !mediaError ? (
              <video
                src={mediaUrl}
                controls
                className="w-full max-h-56 rounded-lg bg-black object-contain shadow-xs"
                onError={handleMediaElementError}
              />
            ) : (
              <div className="p-3 bg-black/5 rounded-lg flex items-center gap-2 text-gray-600 text-[11px]">
                <VideoIcon className="w-4 h-4 text-emerald-700 shrink-0" />
                <span>{hasMedia && mediaError ? 'Video unavailable' : '[Video Attachment]'}</span>
              </div>
            )}
            {message.message_text && message.message_text !== '[Video Attachment]' && (
              <p className="leading-relaxed text-gray-900 break-words">{message.message_text}</p>
            )}
          </div>
        )}

        {type === 'audio' && (
          <div className="space-y-1">
            {hasMedia && mediaUrl && !mediaError ? (
              <div className="p-2 bg-white/70 rounded-lg border border-gray-200 flex flex-col gap-1">
                <div className="flex items-center gap-1.5 text-[10px] font-semibold text-gray-600">
                  <Music className="w-3.5 h-3.5 text-[#075E54]" />
                  <span>Voice / Audio Note</span>
                </div>
                <audio src={mediaUrl} controls preload="metadata" className="w-full h-8" onError={handleMediaElementError} />
              </div>
            ) : (
              <div className="p-2.5 bg-black/5 rounded-lg flex items-center gap-2 text-gray-700">
                <Music className="w-4 h-4 text-emerald-700 shrink-0" />
                <span>{hasMedia && mediaError ? 'Voice / Audio Unavailable' : 'Voice / Audio Message'}</span>
              </div>
            )}
          </div>
        )}

        {type === 'document' && (
          <div className="p-2.5 bg-white/80 rounded-lg border border-gray-200 flex items-center justify-between gap-3">
            <div className="flex items-center gap-2.5 truncate">
              <div className="w-8 h-8 rounded-lg bg-emerald-50 text-[#075E54] flex items-center justify-center shrink-0">
                <FileText className="w-4 h-4" />
              </div>
              <div className="truncate">
                <div className="font-semibold truncate text-gray-900">
                  {message.media_file_name || message.message_text || 'Document.pdf'}
                </div>
                <div className="text-[10px] text-gray-400 font-mono">
                  {message.media_mime_type || 'PDF Document'}
                </div>
              </div>
            </div>

            {hasMedia && (
              <button
                type="button"
                onClick={() =>
                  onOpenMedia &&
                  onOpenMedia({
                    mediaId: message.media_id,
                    fileName: message.media_file_name || 'document',
                    mimeType: message.media_mime_type || 'application/octet-stream',
                  })
                }
                className="p-1.5 rounded-md hover:bg-gray-100 text-[#075E54] transition-colors cursor-pointer shrink-0"
                title="Open document"
              >
                <Download className="w-4 h-4" />
              </button>
            )}
          </div>
        )}

        {type === 'contact' && (
          <div className="p-3 bg-white/80 rounded-lg border border-gray-200 flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-full bg-blue-50 text-blue-700 flex items-center justify-center shrink-0">
              <User className="w-4 h-4" />
            </div>
            <div>
              <div className="font-bold text-gray-900">{message.message_text || 'Contact Card'}</div>
              <div className="text-[10px] text-gray-400">Shared Contact</div>
            </div>
          </div>
        )}

        {type === 'location' && (
          <div className="p-3 bg-white/80 rounded-lg border border-gray-200 flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-full bg-rose-50 text-rose-700 flex items-center justify-center shrink-0">
              <MapPin className="w-4 h-4" />
            </div>
            <div>
              <div className="font-semibold text-gray-900">{message.message_text || 'Location Pin'}</div>
              <div className="text-[10px] text-gray-400">GPS Coordinates Shared</div>
            </div>
          </div>
        )}

        {type === 'reaction' && (
          <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-black/5 text-gray-800 text-[11px] font-semibold">
            <Smile className="w-3.5 h-3.5 text-amber-500" />
            <span>Reacted {message.message_text}</span>
          </div>
        )}

        {/* Fallback for other / unsupported message types */}
        {!['text', 'image', 'video', 'audio', 'document', 'contact', 'location', 'reaction'].includes(type) && (
          <div className="p-2.5 bg-amber-50/70 border border-amber-200/80 rounded-lg flex items-center gap-2 text-amber-900 text-[11px]">
            <AlertCircle className="w-4 h-4 text-amber-600 shrink-0" />
            <div>
              <span className="font-bold uppercase tracking-wider text-[10px]">[{type} Message]</span>
              <p className="text-gray-600 mt-0.5">{message.message_text || 'Interactive or unsupported WhatsApp payload.'}</p>
            </div>
          </div>
        )}

        {/* Timestamp & read receipts */}
        <div className="flex items-center justify-end gap-1 text-[9px] text-gray-400 mt-1 select-none">
          <span>{formattedTime}</span>
          {isOutgoing && <CheckCheck className="w-3.5 h-3.5 text-blue-500" />}
        </div>
      </div>
    </div>
  );
}

export default React.memo(MessageBubble);

