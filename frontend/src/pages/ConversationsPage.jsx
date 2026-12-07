import React, { useState, useEffect, useLayoutEffect, useRef, useMemo, useCallback } from 'react';
import { useSearchParams, useOutletContext } from 'react-router-dom';
import {
  MessageSquare,
  Lock,
  Search,
  User,
  Sparkles,
  AlertCircle,
  FileText,
  Image as ImageIcon,
  Video as VideoIcon,
  Music,
  ChevronUp,
  Info,
  Shield,
  Eye,
  PanelRightClose,
  PanelRightOpen,
  Wifi,
  Users,
  X,
  ChevronLeft,
  Download,
  Menu,
} from 'lucide-react';
import { salespersonsAPI, customersAPI, conversationsAPI, whatsappAPI, isSalespersonUnavailable } from '../services/api';
import { sseManager } from '../services/sseManager';
import MessageBubble from '../components/chat/MessageBubble';
import MediaViewerModal from '../components/chat/MediaViewerModal';

// Newest last-message metadata wins: a stale API response or customer update must never revert a live value
function keepNewestMessageMeta(incoming, existing) {
  if (!existing) return incoming;
  const incomingTs = incoming.last_message_at ? new Date(incoming.last_message_at).getTime() : 0;
  const existingTs = existing.last_message_at ? new Date(existing.last_message_at).getTime() : 0;
  if (existingTs <= incomingTs) return incoming;
  return { ...incoming, last_message_at: existing.last_message_at, last_message_preview: existing.last_message_preview };
}

// Newest conversation first (customers without a message sink to the bottom)
function byLatestMessage(a, b) {
  const ta = a.last_message_at ? new Date(a.last_message_at).getTime() : 0;
  const tb = b.last_message_at ? new Date(b.last_message_at).getTime() : 0;
  return tb - ta;
}

export default function ConversationsPage() {
  const [searchParams] = useSearchParams();
  const { openSidebar } = useOutletContext() || {};
  const initialConvId = searchParams.get('conversationId');
  const initialSpId = searchParams.get('salespersonId');

  // Salesperson & Customer selection state
  const [salespersons, setSalespersons] = useState([]);
  const [selectedSalespersonId, setSelectedSalespersonId] = useState(initialSpId || '');
  const [salespersonStatus, setSalespersonStatus] = useState('Not Connected');
  const [syncStatus, setSyncStatus] = useState('Waiting for device pairing');
  const [syncProgress, setSyncProgress] = useState(null);
  const [customers, setCustomers] = useState([]);
  const [customerSearch, setCustomerSearch] = useState('');
  const [activeCustomerId, setActiveCustomerId] = useState(null);
  const [activeCustomer, setActiveCustomer] = useState(null);
  const [activeConversationId, setActiveConversationId] = useState(initialConvId || null);

  // Mobile layout state: 'list' | 'chat'
  const [mobileView, setMobileView] = useState(initialConvId ? 'chat' : 'list');
  const [mobileDetailsOpen, setMobileDetailsOpen] = useState(false);

  // Messages & Pagination state (Default 20 messages for fast rendering)
  const [messages, setMessages] = useState([]);
  const [loadingSalespersons, setLoadingSalespersons] = useState(true);
  const [loadingCustomers, setLoadingCustomers] = useState(false);
  const [loadingMessages, setLoadingMessages] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [messagePagination, setMessagePagination] = useState({ total: 0, page: 1, limit: 20, totalPages: 1 });
  const [sseStatus, setSseStatus] = useState('connecting');
  const [error, setError] = useState(null);

  // UI Panels state for Desktop
  const [showDetailsPane, setShowDetailsPane] = useState(true);
  const [activeMediaModal, setActiveMediaModal] = useState({
    isOpen: false,
    mediaId: null,
    fileName: '',
    mimeType: '',
  });

  const chatContainerRef = useRef(null);
  // Customer list reading position: re-sorting on live updates must not jump the reader to the top
  const listContainerRef = useRef(null);
  const listScrollTopRef = useRef(0);
  const messagesEndRef = useRef(null);
  const isNearBottomRef = useRef(true);

  // Synchronized refs for stable SSE event subscriptions without reconnect thrashing
  const selectedSalespersonIdRef = useRef(selectedSalespersonId);
  const reconcileTimerRef = useRef(null);
  const activeConversationIdRef = useRef(activeConversationId);
  const activeCustomerIdRef = useRef(activeCustomerId);

  useEffect(() => {
    selectedSalespersonIdRef.current = selectedSalespersonId;
  }, [selectedSalespersonId]);

  useEffect(() => {
    activeConversationIdRef.current = activeConversationId;
  }, [activeConversationId]);

  useEffect(() => {
    activeCustomerIdRef.current = activeCustomerId;
  }, [activeCustomerId]);

  // 1. Fetch salespersons on mount
  useEffect(() => {
    const fetchSalespersons = async () => {
      try {
        setLoadingSalespersons(true);
        const res = await salespersonsAPI.getAll();
        if (res.success && Array.isArray(res.data)) {
          setSalespersons(res.data);
          if (!selectedSalespersonId && res.data.length > 0) {
            setSelectedSalespersonId(res.data[0].id);
          }
        }
      } catch (err) {
        setError(err.response?.data?.message || 'Failed to load salespersons list.');
      } finally {
        setLoadingSalespersons(false);
      }
    };

    fetchSalespersons();
  }, []);

  // 2. Fetch customers when salesperson changes
  useEffect(() => {
    if (!selectedSalespersonId) return;
    setActiveCustomerId(null);
    setActiveCustomer(null);
    setActiveConversationId(null);
    setMessages([]);
    setMobileView('list');
    setMobileDetailsOpen(false);
    listScrollTopRef.current = 0; // a different rep starts at the top of its own list
  }, [selectedSalespersonId]);

  // Restore the reader's list position after a re-render (e.g. a live message re-sorts the list)
  useLayoutEffect(() => {
    const el = listContainerRef.current;
    if (el && listScrollTopRef.current > 0 && el.scrollTop !== listScrollTopRef.current) {
      el.scrollTop = listScrollTopRef.current;
    }
  }, [customers]);

  const fetchCustomersList = useCallback(
    async (signal = null, { autoSelectDesktop = false } = {}) => {
      if (!selectedSalespersonId || isSalespersonUnavailable(selectedSalespersonId)) {
        setCustomers([]);
        return;
      }
      try {
        setLoadingCustomers(true);
        setError(null);
        const res = await customersAPI.getBySalesperson(
          selectedSalespersonId,
          { search: customerSearch },
          signal ? { signal } : {}
        );

        if (signal?.aborted) return;

        if (res.success && Array.isArray(res.data)) {
          // Merge with live state so a response fetched before a live message cannot revert it
          setCustomers((prev) => {
            const live = new Map(prev.map((c) => [c.id, c]));
            return res.data.map((c) => keepNewestMessageMeta(c, live.get(c.id))).sort(byLatestMessage);
          });

          if (initialConvId) {
            const found = res.data.find((c) => c.conversation_id === initialConvId);
            if (found) {
              setActiveCustomerId(found.id);
              setActiveCustomer(found);
              setActiveConversationId(found.conversation_id);
              setMobileView('chat');
              return;
            }
          }

          if (
            autoSelectDesktop &&
            !activeConversationIdRef.current &&
            res.data.length > 0 &&
            res.data[0].conversation_id &&
            window.innerWidth >= 1024
          ) {
            setActiveCustomerId(res.data[0].id);
            setActiveCustomer(res.data[0]);
            setActiveConversationId(res.data[0].conversation_id);
          }
        }
      } catch (err) {
        if (err?.code === 'ERR_CANCELED') return;
        setError(err.response?.data?.message || 'Failed to fetch customer conversations.');
      } finally {
        if (!signal?.aborted) {
          setLoadingCustomers(false);
        }
      }
    },
    [selectedSalespersonId, customerSearch, initialConvId]
  );

  // 2. Fetch customers for selected salesperson (with search debounce and AbortController)
  useEffect(() => {
    const controller = new AbortController();
    const timer = setTimeout(() => fetchCustomersList(controller.signal, { autoSelectDesktop: true }), 200);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [fetchCustomersList]);

  // Fetch salesperson status & sync telemetry
  const fetchStatus = useCallback((signal = null) => {
    if (!selectedSalespersonId || isSalespersonUnavailable(selectedSalespersonId)) return;
    whatsappAPI
      .getStatus(selectedSalespersonId, signal ? { signal } : {})
      .then((res) => {
        if (res.success && res.data) {
          setSalespersonStatus(res.data.status);
          setSyncStatus(res.data.syncStatus || 'Waiting for device pairing');
          setSyncProgress(res.data.syncProgress || null);
        }
      })
      .catch(() => {});
  }, [selectedSalespersonId]);

  useEffect(() => {
    const controller = new AbortController();
    fetchStatus(controller.signal);
    return () => controller.abort();
  }, [fetchStatus]);

  // 3. Fetch conversation messages (Latest 20 messages first, with cancellation guard)
  const fetchMessages = useCallback((signal = null) => {
    if (!activeConversationId) {
      setMessages([]);
      return;
    }

    setLoadingMessages(true);
    setError(null);
    conversationsAPI
      .getMessages(
        activeConversationId,
        {
          page: 1,
          limit: 20,
          salespersonId: selectedSalespersonId,
        },
        signal ? { signal } : {}
      )
      .then((res) => {
        if (signal?.aborted) return;
        if (res.success && Array.isArray(res.data)) {
          setMessages(res.data);
          if (res.pagination) {
            setMessagePagination(res.pagination);
          }
        }
      })
      .catch((err) => {
        if (err?.code === 'ERR_CANCELED') return;
        setError(err.response?.data?.message || 'Failed to load messages.');
      })
      .finally(() => {
        if (!signal?.aborted) {
          setLoadingMessages(false);
        }
      });
  }, [activeConversationId, selectedSalespersonId]);

  useEffect(() => {
    const controller = new AbortController();
    fetchMessages(controller.signal);
    return () => controller.abort();
  }, [fetchMessages]);

  // 4. Scroll tracking with upward load-older trigger
  const handleScroll = () => {
    if (!chatContainerRef.current) return;
    const { scrollTop, scrollHeight, clientHeight } = chatContainerRef.current;
    isNearBottomRef.current = scrollHeight - scrollTop - clientHeight < 120;

    // Upward scroll detection: fetch older messages when scrolled near top
    if (scrollTop < 30 && !loadingOlder && messagePagination.page < messagePagination.totalPages) {
      handleLoadOlder();
    }
  };

  // A newly opened conversation starts at the latest message
  useEffect(() => {
    isNearBottomRef.current = true;
  }, [activeConversationId]);

  // Scroll only the message viewport (never the page) when new messages arrive and the reader is near the bottom
  useEffect(() => {
    const el = chatContainerRef.current;
    if (el && isNearBottomRef.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [messages]);

  // 5. Load older messages with scroll position retention (pagination)
  const handleLoadOlder = async () => {
    if (!activeConversationId || loadingOlder || messagePagination.page >= messagePagination.totalPages) {
      return;
    }

    const scrollContainer = chatContainerRef.current;
    const prevScrollHeight = scrollContainer ? scrollContainer.scrollHeight : 0;

    try {
      setLoadingOlder(true);
      const nextPage = messagePagination.page + 1;
      const res = await conversationsAPI.getMessages(activeConversationId, {
        page: nextPage,
        limit: messagePagination.limit,
        salespersonId: selectedSalespersonId,
      });

      if (res.success && Array.isArray(res.data)) {
        setMessages((prev) => {
          const existingIds = new Set(prev.map((m) => m.id));
          const uniqueOlder = res.data.filter((m) => !existingIds.has(m.id));
          return [...uniqueOlder, ...prev];
        });

        if (res.pagination) {
          setMessagePagination((prev) => ({ ...prev, page: nextPage }));
        }

        requestAnimationFrame(() => {
          if (scrollContainer) {
            const newScrollHeight = scrollContainer.scrollHeight;
            scrollContainer.scrollTop = newScrollHeight - prevScrollHeight;
          }
        });
      }
    } catch (err) {
      setError(err.response?.data?.message || 'Failed to load older messages.');
    } finally {
      setLoadingOlder(false);
    }
  };

  // 6. Subscribe to single shared tab-level SSE connection (batched history + immediate live)
  useEffect(() => {
    const applyMessageEventsBatch = (eventsList) => {
      const relevant = [];
      for (const evt of eventsList) {
        const repId =
          evt.salespersonId ||
          evt.data?.customer?.salesperson_id ||
          evt.customer?.salesperson_id;
        if (repId && repId === selectedSalespersonIdRef.current) {
          relevant.push(evt);
        }
      }
      if (relevant.length === 0) return;

      // Single batched customer sidebar update (monotonic timestamp guard prevents older previews overwriting newer ones)
      setCustomers((prev) => {
        let next = null;
        for (const evt of relevant) {
          const customer = evt.data?.customer || evt.customer || evt.payload?.customer;
          const conversation = evt.data?.conversation || evt.conversation || evt.payload?.conversation;
          if (!customer || !conversation) continue;

          if (!next) next = [...prev];
          const incomingTs = conversation.last_message_at
            ? new Date(conversation.last_message_at).getTime()
            : 0;
          const idx = next.findIndex((c) => c.id === customer.id);

          if (idx !== -1) {
            const existing = next[idx];
            const prevTs = existing.last_message_at ? new Date(existing.last_message_at).getTime() : 0;
            const shouldAdvancePreview = !prevTs || incomingTs >= prevTs;
            next[idx] = {
              ...existing,
              ...customer,
              conversation_id: existing.conversation_id || conversation.id,
              last_message_at: shouldAdvancePreview ? conversation.last_message_at : existing.last_message_at,
              last_message_preview: shouldAdvancePreview
                ? conversation.last_message_preview
                : existing.last_message_preview,
            };
          } else {
            next.push({
              ...customer,
              conversation_id: conversation.id,
              last_message_at: conversation.last_message_at,
              last_message_preview: conversation.last_message_preview,
            });
          }
        }

        if (!next) return prev;
        next.sort((a, b) => {
          const ta = a.last_message_at ? new Date(a.last_message_at).getTime() : 0;
          const tb = b.last_message_at ? new Date(b.last_message_at).getTime() : 0;
          return tb - ta;
        });
        return next;
      });

      // Single batched message thread update for active conversation
      const activeConvId = activeConversationIdRef.current;
      if (!activeConvId) return;

      const convMsgs = [];
      for (const evt of relevant) {
        const conversation = evt.data?.conversation || evt.conversation || evt.payload?.conversation;
        const message = evt.data?.message || evt.message || evt.payload?.message;
        if (conversation && conversation.id === activeConvId && message) {
          convMsgs.push(message);
        }
      }
      if (convMsgs.length === 0) return;

      setMessages((prev) => {
        const knownIds = new Set();
        const knownWaIds = new Set();
        for (const m of prev) {
          if (m.id) knownIds.add(m.id);
          if (m.whatsapp_message_id) knownWaIds.add(m.whatsapp_message_id);
        }

        const additions = [];
        for (const msg of convMsgs) {
          if (msg.id && knownIds.has(msg.id)) continue;
          if (msg.whatsapp_message_id && knownWaIds.has(msg.whatsapp_message_id)) continue;
          if (msg.id) knownIds.add(msg.id);
          if (msg.whatsapp_message_id) knownWaIds.add(msg.whatsapp_message_id);
          additions.push(msg);
        }

        if (additions.length === 0) return prev;
        const merged = [...prev, ...additions];
        // Sort deterministically by message_timestamp ascending when historical & live mix
        merged.sort((a, b) => {
          const ta = a.message_timestamp ? new Date(a.message_timestamp).getTime() : 0;
          const tb = b.message_timestamp ? new Date(b.message_timestamp).getTime() : 0;
          if (ta !== tb) return ta - tb;
          return String(a.id || a.whatsapp_message_id || '').localeCompare(String(b.id || b.whatsapp_message_id || ''));
        });
        return merged;
      });
    };

    const unsubSSE = sseManager.subscribe((data) => {
      if (!data) return;

      if (data.type === 'history_batch' && Array.isArray(data.events)) {
        applyMessageEventsBatch(data.events);
        return;
      }

      if (data.type === 'new_message') {
        applyMessageEventsBatch([data]);
        return;
      }

      // Edits and revokes: update the stored message text in place; revoked messages lose their attachment
      if (data.type === 'message_updated') {
        const repId = data.salespersonId;
        if (repId && repId === selectedSalespersonIdRef.current && data.whatsappMessageId) {
          setMessages((prev) => {
            let changed = false;
            const next = prev.map((m) => {
              if (m.whatsapp_message_id !== data.whatsappMessageId) return m;
              changed = true;
              return {
                ...m,
                message_text: data.messageText ?? m.message_text,
                ...(data.mediaRemoved ? { media_id: null, media_state: null, media_status: null } : {}),
              };
            });
            return changed ? next : prev;
          });
        }
        return;
      }

      if (data.type === 'media_ready' || data.type === 'media_failed') {
        const repId = data.salespersonId;
        if (repId && repId === selectedSalespersonIdRef.current && data.mediaId) {
          setMessages((prev) => {
            let changed = false;
            const next = prev.map((m) => {
              if (m.media_id !== data.mediaId) return m;
              changed = true;
              return {
                ...m,
                media_status: data.type === 'media_ready' ? 'ready' : 'failed',
                media_file_path: data.media?.file_path ?? m.media_file_path,
                media_file_name: data.media?.file_name ?? m.media_file_name,
                media_mime_type: data.media?.mime_type ?? m.media_mime_type,
              };
            });
            return changed ? next : prev;
          });
        }
        return;
      }

      if (data.type === 'customer_updated') {
        const updatedCustomer = data.data || data.payload;
        const repId = data.salespersonId || updatedCustomer?.salesperson_id;

        if (repId && repId === selectedSalespersonIdRef.current && updatedCustomer) {
          const mergedId = data.mergedCustomerId;
          if (mergedId && mergedId !== updatedCustomer.id) {
            // Verified duplicate consolidated into the canonical customer: drop the obsolete sidebar entry
            setCustomers((prev) => {
              const others = prev.filter((c) => c.id !== mergedId);
              if (others.some((c) => c.id === updatedCustomer.id)) {
                return others.map((c) => (c.id === updatedCustomer.id ? keepNewestMessageMeta({ ...c, ...updatedCustomer }, c) : c));
              }
              return [updatedCustomer, ...others];
            });

            // Keep the open conversation selected: remap to the canonical customer/conversation.
            // Messages reload through the activeConversationId effect.
            if (activeCustomerIdRef.current === mergedId) {
              activeCustomerIdRef.current = updatedCustomer.id;
              setActiveCustomerId(updatedCustomer.id);
              setActiveCustomer(updatedCustomer);
            }
            if (data.mergedConversationId && activeConversationIdRef.current === data.mergedConversationId) {
              activeConversationIdRef.current = data.conversationId;
              setActiveConversationId(data.conversationId);
            }
            return;
          }

          setCustomers((prev) =>
            prev.map((c) => (c.id === updatedCustomer.id ? keepNewestMessageMeta({ ...c, ...updatedCustomer }, c) : c))
          );

          if (activeCustomerIdRef.current === updatedCustomer.id) {
            setActiveCustomer((prev) => (prev ? { ...prev, ...updatedCustomer } : prev));
          }
        }
        return;
      }

      if (data.type === 'connection_status') {
        const repId = data.salespersonId;
        if (repId && repId === selectedSalespersonIdRef.current) {
          setSalespersonStatus(data.status);
          if (data.syncStatus) setSyncStatus(data.syncStatus);
        }
        return;
      }

      if (data.type === 'sync_progress') {
        const repId = data.salespersonId;
        if (repId && repId === selectedSalespersonIdRef.current) {
          setSyncStatus(data.status);
          if (data.progress) setSyncProgress(data.progress);
        }
        return;
      }

      if (data.type === 'reconcile_needed') {
        // Coalesce bursts (visibility + reconnect + online) into one refresh
        if (reconcileTimerRef.current) return;
        reconcileTimerRef.current = setTimeout(() => {
          reconcileTimerRef.current = null;
          fetchStatus();
          fetchCustomersList();
          if (activeConversationIdRef.current) {
            fetchMessages();
          }
        }, 800);
      }
    });

    const unsubStatus = sseManager.subscribeStatus((statusVal) => {
      setSseStatus(statusVal === 'idle' ? 'connecting' : statusVal);
    });

    return () => {
      unsubSSE();
      unsubStatus();
      if (reconcileTimerRef.current) {
        clearTimeout(reconcileTimerRef.current);
        reconcileTimerRef.current = null;
      }
    };
  }, [fetchStatus, fetchCustomersList, fetchMessages]);

  const selectedSalesperson = useMemo(
    () => salespersons.find((s) => s.id === selectedSalespersonId),
    [salespersons, selectedSalespersonId]
  );

  const chatMediaList = useMemo(
    () => messages.filter((m) => Boolean(m.media_id)),
    [messages]
  );

  // Read-only CSV transcript export for loaded conversation messages
  const handleExportTranscript = () => {
    if (!activeCustomer || messages.length === 0) return;
    const escapeCsv = (val) => `"${String(val ?? '').replace(/"/g, '""')}"`;
    const rows = [
      ['Timestamp', 'Direction', 'Sender', 'Type', 'Message'],
      ...messages.map((m) => [
        m.message_timestamp ? new Date(m.message_timestamp).toISOString() : '',
        m.direction || '',
        m.direction === 'outgoing'
          ? selectedSalesperson?.name || 'Salesperson'
          : m.participant_name || getCustomerDisplayName(activeCustomer),
        m.message_type || 'text',
        m.message_text || '',
      ]),
    ];
    const csv = rows.map((r) => r.map(escapeCsv).join(',')).join('\r\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = window.URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `chat_${getCustomerDisplayName(activeCustomer).replace(/[^a-z0-9_-]/gi, '_')}.csv`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    window.URL.revokeObjectURL(url);
  };

  // Helper for customer display name
  const getCustomerDisplayName = (c) => {
    if (!c) return 'Unknown Contact';
    const isGroup = c.contact_type === 'group' || c.whatsapp_id?.endsWith('@g.us');
    if (isGroup) {
      if (c.group_subject && !c.group_subject.includes('@')) return c.group_subject;
      if (c.display_name && !c.display_name.includes('@')) return c.display_name;
      return 'WhatsApp Group';
    }
    if (c.display_name && !c.display_name.includes('@') && c.display_name !== c.phone_number) {
      return c.display_name;
    }
    // Never show LID digits as a phone or name: unresolved contacts read "Unknown number"
    return c.phone_number || 'Unknown number';
  };

  // Details pane content component (shared between desktop right column and mobile drawer)
  const renderCustomerDetailsContent = (customer) => {
    if (!customer) {
      return (
        <div className="p-8 text-center text-gray-400 text-xs">
          Select a customer to view contact details and media.
        </div>
      );
    }

    const isGroup = customer.contact_type === 'group' || customer.whatsapp_id?.endsWith('@g.us');
    const isLid = customer.whatsapp_id?.endsWith('@lid');
    const primaryName = getCustomerDisplayName(customer);

    return (
      <div className="p-4 space-y-5 text-xs">
        {/* Profile Card */}
        <div className="flex flex-col items-center text-center p-4 bg-gray-50 rounded-xl border border-gray-100">
          <div
            className={`w-16 h-16 rounded-full text-white flex items-center justify-center font-bold text-lg mb-2 shadow-xs ${
              isGroup ? 'bg-amber-600' : 'bg-[#075E54]'
            }`}
          >
            {isGroup ? <Users className="w-8 h-8" /> : primaryName.slice(0, 2).toUpperCase()}
          </div>
          <h3 className="font-bold text-sm text-gray-900 break-words max-w-full">
            {primaryName}
          </h3>
          <p className="text-gray-500 font-mono text-[11px] mt-0.5">
            {isGroup ? 'Group Conversation' : customer.phone_number || 'No phone recorded'}
          </p>
        </div>

        {/* Metadata List */}
        <div className="space-y-2.5">
          <div className="flex items-center justify-between p-2.5 rounded-lg bg-gray-50 border border-gray-100">
            <span className="text-gray-500">Thread Type</span>
            <span className="text-[10px] font-bold uppercase px-2 py-0.5 rounded bg-white border border-gray-200">
              {isGroup ? 'WhatsApp Group' : isLid ? 'LID Contact' : 'Direct Contact'}
            </span>
          </div>

          <div className="flex items-center justify-between p-2.5 rounded-lg bg-gray-50 border border-gray-100">
            <span className="text-gray-500">WhatsApp Identifier</span>
            <span className="font-mono text-[10px] text-gray-800 font-semibold truncate max-w-[140px]" title={customer.whatsapp_id}>
              {customer.whatsapp_id}
            </span>
          </div>

          <div className="flex items-center justify-between p-2.5 rounded-lg bg-gray-50 border border-gray-100">
            <span className="text-gray-500">First Contacted</span>
            <span className="text-gray-800 font-semibold">
              {customer.created_at ? new Date(customer.created_at).toLocaleDateString() : 'N/A'}
            </span>
          </div>

          <div className="flex items-center justify-between p-2.5 rounded-lg bg-gray-50 border border-gray-100">
            <span className="text-gray-500">Logged Messages</span>
            <span className="font-mono text-gray-800 font-bold">
              {messagePagination.total}
            </span>
          </div>
        </div>

        {/* Monitored Salesperson Card */}
        <div className="p-3.5 rounded-xl border border-emerald-100 bg-emerald-50/50">
          <span className="text-[10px] uppercase font-bold text-emerald-800 tracking-wider block mb-1">
            Assigned Salesperson
          </span>
          <div className="font-bold text-xs text-gray-900">
            {selectedSalesperson?.name}
          </div>
          <div className="text-[11px] font-mono text-gray-600 mt-0.5">
            {selectedSalesperson?.phone_number}
          </div>
          <div className="mt-2 flex items-center gap-1.5 text-[10px] text-emerald-700 font-medium">
            <Wifi className="w-3 h-3 text-[#25D366]" />
            <span>Status: {selectedSalesperson?.connection_status || 'Active'}</span>
          </div>
        </div>

        {/* Media Attachments in Chat */}
        <div className="space-y-2">
          <span className="text-[10px] uppercase font-bold text-gray-400 tracking-wider block">
            Shared Media ({chatMediaList.length})
          </span>
          {chatMediaList.length === 0 ? (
            <p className="text-[11px] text-gray-400 italic">No media shared in this thread.</p>
          ) : (
            <div className="space-y-1.5 max-h-40 overflow-y-auto pr-1">
              {chatMediaList.map((m) => (
                <button
                  key={m.id}
                  type="button"
                  onClick={() =>
                    setActiveMediaModal({
                      isOpen: true,
                      mediaId: m.media_id,
                      fileName: m.media_file_name || 'media',
                      mimeType: m.media_mime_type || 'application/octet-stream',
                    })
                  }
                  className="w-full text-left p-2 rounded-lg bg-gray-50 hover:bg-gray-100 border border-gray-100 flex items-center justify-between gap-2 transition-colors cursor-pointer min-h-[38px]"
                >
                  <div className="flex items-center gap-2 truncate">
                    {m.message_type === 'image' && <ImageIcon className="w-3.5 h-3.5 text-emerald-600 shrink-0" />}
                    {m.message_type === 'video' && <VideoIcon className="w-3.5 h-3.5 text-emerald-600 shrink-0" />}
                    {m.message_type === 'audio' && <Music className="w-3.5 h-3.5 text-emerald-600 shrink-0" />}
                    {m.message_type === 'document' && <FileText className="w-3.5 h-3.5 text-emerald-600 shrink-0" />}
                    <span className="text-[11px] text-gray-700 font-medium truncate">
                      {m.media_file_name || `${m.message_type} file`}
                    </span>
                  </div>
                  <Eye className="w-3.5 h-3.5 text-gray-400 shrink-0" />
                </button>
              ))}
            </div>
          )}
        </div>

        {/* Read-Only Notice */}
        <div className="p-3 bg-gray-50 rounded-xl border border-gray-200 flex items-start gap-2 text-[10px] text-gray-500">
          <Shield className="w-4 h-4 text-[#075E54] shrink-0 mt-0.5" />
          <div className="leading-relaxed">
            <strong>Read-Only Oversight:</strong> Real-time conversation monitoring without message composition.
          </div>
        </div>
      </div>
    );
  };

  return (
    // Mobile/tablet: the page fills the workspace (see .app-workspace in index.css); only the panels scroll.
    <div className={`flex flex-col gap-3.5 animate-fadeIn min-w-0 lg:h-auto max-lg:flex-1 max-lg:min-h-0 max-lg:overflow-hidden ${mobileView === 'chat' ? 'max-lg:gap-0 max-lg:p-0' : 'max-lg:p-2.5'}`}>
      {/* Top Controls Header (mobile: compact bar with menu + rep selector; hidden while chat is open) */}
      <div className={`bg-white rounded-xl border border-gray-200/80 p-3.5 sm:p-4 shadow-2xs flex-col md:flex-row md:items-center justify-between gap-3 shrink-0 max-lg:p-2.5 max-lg:flex-row max-lg:items-center max-lg:gap-2 ${mobileView === 'chat' ? 'hidden lg:flex' : 'flex'}`}>
        <div className="flex items-center gap-2 sm:gap-3 min-w-0 flex-1">
          <button
            type="button"
            onClick={() => openSidebar && openSidebar()}
            className="lg:hidden shrink-0 min-w-[44px] min-h-[44px] flex items-center justify-center rounded-lg text-gray-700 hover:bg-gray-100 active:bg-gray-200 transition-colors cursor-pointer"
            aria-label="Open navigation menu"
          >
            <Menu className="w-5 h-5" />
          </button>
          <div className="p-2.5 rounded-xl bg-[#075E54]/10 text-[#075E54] shrink-0 max-lg:hidden">
            <MessageSquare className="w-5 h-5" />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h1 className="text-base sm:text-lg font-bold text-gray-900 tracking-tight truncate">
                Conversations
              </h1>
              <span className="text-[10px] uppercase font-bold tracking-wider px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-800 border border-emerald-200 shrink-0">
                Read-Only
              </span>
            </div>
            <p className="text-xs text-gray-500 mt-0.5 truncate hidden sm:block">
              Monitor customer communications and chat history across your sales team.
            </p>
          </div>
        </div>

        {/* Global Rep Selector */}
        <div className="flex items-center gap-2 w-full md:w-auto md:max-w-[260px] max-lg:w-auto max-lg:max-w-[60%] min-w-0 shrink-0">
          <span className="text-xs font-semibold text-gray-500 whitespace-nowrap shrink-0 max-lg:hidden">
            Rep:
          </span>
          <select
            value={selectedSalespersonId}
            onChange={(e) => {
              const newSpId = e.target.value;
              if (newSpId === selectedSalespersonId) return;
              setSelectedSalespersonId(newSpId);
              setCustomers([]);
              setMessages([]);
              setActiveCustomerId(null);
              setActiveCustomer(null);
              setActiveConversationId(null);
              setCustomerSearch('');
              setMobileView('list');
              setMobileDetailsOpen(false);
            }}
            disabled={loadingSalespersons || salespersons.length === 0}
            className="w-full md:w-auto max-lg:w-auto max-w-full min-w-0 truncate pl-3 pr-8 py-2 text-xs font-semibold rounded-lg border border-gray-300 bg-white text-gray-800 focus:outline-none focus:ring-2 focus:ring-[#075E54]/30 focus:border-[#075E54] cursor-pointer min-h-[44px] sm:min-h-[36px]"
          >
            {salespersons.map((sp) => (
              <option key={sp.id} value={sp.id}>
                {sp.name} ({sp.phone_number})
              </option>
            ))}
          </select>
        </div>
      </div>

      {/* Operational Status & Background Sync Telemetry Bar (desktop only; removed from the mobile workspace) */}
      {selectedSalesperson && (
        <div className="hidden lg:flex bg-emerald-50/60 rounded-xl border border-emerald-200/80 px-3.5 py-2.5 flex-wrap items-center justify-between gap-2.5 text-xs shrink-0">
          <div className="flex items-center gap-2.5">
            <div className="flex items-center gap-1.5 font-semibold text-gray-800">
              <span
                className={`w-2 h-2 rounded-full ${
                  salespersonStatus === 'Connected'
                    ? 'bg-[#25D366] animate-pulse'
                    : salespersonStatus === 'Waiting for QR Scan'
                    ? 'bg-amber-500 animate-pulse'
                    : 'bg-gray-400'
                }`}
              />
              <span>{salespersonStatus}</span>
            </div>

            {salespersonStatus === 'Connected' && (
              <span className="inline-flex items-center gap-1 text-[11px] font-medium text-emerald-800 bg-white px-2 py-0.5 rounded-full border border-emerald-300">
                <Wifi className="w-3 h-3 text-[#25D366]" />
                <span className="hidden sm:inline">Live Monitoring Active</span>
                <span className="sm:hidden">Live</span>
              </span>
            )}
          </div>

          <div className="flex items-center gap-1.5 text-gray-600 text-[11px] min-w-0 max-w-full truncate">
            <Sparkles className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
            <span className="font-semibold text-gray-800 hidden sm:inline">72h Sync:</span>
            <span className="text-emerald-950 font-medium truncate">{syncStatus}</span>
            {syncProgress && (
              <span className="text-gray-500 hidden md:inline">
                ({syncProgress.messagesSaved ?? syncProgress.messagesProcessed ?? 0} saved • {syncProgress.customersDiscovered || 0} contacts
                {syncProgress.historyCoverage ? ` • ${syncProgress.historyCoverage}` : ''})
              </span>
            )}
          </div>
        </div>
      )}

      {/* Error alert */}
      {error && (
        <div className="p-3.5 rounded-lg bg-rose-50 border border-rose-200 text-rose-800 text-xs flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <AlertCircle className="w-4 h-4 text-rose-600 shrink-0" />
            <span className="truncate">{error}</span>
          </div>
          <button
            onClick={() => setError(null)}
            className="text-xs font-semibold text-rose-700 hover:underline min-h-[44px] min-w-[44px] flex items-center justify-center cursor-pointer"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* ========================================================= */}
      {/* RESPONSIVE CONVERSATIONS WORKSPACE CONTAINER              */}
      {/* Mobile: Full-width switches between List and Chat         */}
      {/* Desktop (lg:): Three simultaneous side-by-side columns    */}
      {/* ========================================================= */}
      <div className={`relative flex-1 min-h-0 bg-white rounded-2xl border border-gray-200/90 shadow-sm overflow-hidden flex flex-col lg:flex-row lg:flex-none lg:h-[calc(100dvh-220px)] lg:min-h-[520px] lg:max-h-[820px] ${mobileView === 'chat' ? 'max-lg:rounded-none max-lg:border-0 max-lg:shadow-none' : ''}`}>
        {/* ========================================================= */}
        {/* SECTION 1: CONVERSATION LIST (Mobile & Desktop)           */}
        {/* ========================================================= */}
        <div
          className={`absolute inset-0 min-h-0 min-w-0 flex flex-col bg-white transition-transform duration-200 ease-out lg:static lg:inset-auto lg:w-64 xl:w-80 lg:shrink-0 lg:translate-x-0 lg:visible lg:flex lg:border-r lg:border-gray-200 ${
            mobileView === 'list' ? 'translate-x-0 visible' : '-translate-x-full invisible'
          }`}
        >
          {/* Search bar */}
          <div className="p-3 border-b border-gray-100 bg-gray-50/70 shrink-0">
            <div className="relative">
              <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
              <input
                type="text"
                placeholder="Search customers or phone..."
                value={customerSearch}
                onChange={(e) => setCustomerSearch(e.target.value)}
                className="w-full pl-9 pr-3 py-2 text-xs rounded-lg border border-gray-200 bg-white placeholder:text-gray-400 focus:outline-none focus:ring-2 focus:ring-[#075E54]/30 focus:border-[#075E54] min-h-[40px] sm:min-h-[36px]"
              />
            </div>
          </div>

          {/* Customer threads header */}
          <div className="px-4 py-2.5 bg-gray-50/40 border-b border-gray-100 flex items-center justify-between text-xs text-gray-500 shrink-0">
            <span className="font-semibold text-gray-600">Customer Contacts</span>
            <span className="text-[11px] font-mono font-bold text-gray-400">
              {customers.length} chats
            </span>
          </div>

          {/* Customer list items */}
          <div
            ref={listContainerRef}
            onScroll={(e) => {
              listScrollTopRef.current = e.currentTarget.scrollTop;
            }}
            className="divide-y divide-gray-100 overflow-y-auto overscroll-contain flex-1 min-h-0"
          >
            {loadingCustomers ? (
              <div className="p-10 flex flex-col items-center justify-center gap-2">
                <div className="w-6 h-6 border-2 border-emerald-200 border-t-[#075E54] rounded-full animate-spin" />
                <span className="text-xs text-gray-400">Loading customers...</span>
              </div>
            ) : customers.length === 0 ? (
              <div className="p-8 text-center text-gray-400 text-xs leading-relaxed">
                <User className="w-8 h-8 text-gray-300 mx-auto mb-2" />
                No customer interactions recorded yet for {selectedSalesperson?.name || 'this rep'}.
              </div>
            ) : (
              customers.map((c) => {
                const isSelected = activeCustomerId === c.id;
                const formattedTime = c.last_message_at
                  ? new Date(c.last_message_at).toLocaleTimeString([], {
                      hour: '2-digit',
                      minute: '2-digit',
                    })
                  : '';

                const isGroup = c.contact_type === 'group' || c.whatsapp_id?.endsWith('@g.us');
                const isLid = c.whatsapp_id?.endsWith('@lid');
                const primaryName = getCustomerDisplayName(c);

                return (
                  <button
                    key={c.id}
                    onClick={() => {
                      setActiveCustomerId(c.id);
                      setActiveCustomer(c);
                      setActiveConversationId(c.conversation_id);
                      setMobileView('chat'); // Automatically open chat full screen on mobile
                    }}
                    className={`w-full text-left p-3.5 transition-colors cursor-pointer block border-l-4 min-h-[58px] ${
                      isSelected
                        ? 'bg-emerald-50/80 border-[#075E54]'
                        : 'border-transparent hover:bg-gray-50 active:bg-gray-100'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2 mb-1">
                      <div className="flex items-center gap-2 truncate">
                        <div
                          className={`w-7 h-7 rounded-full flex items-center justify-center text-[10px] font-bold shrink-0 ${
                            isGroup ? 'bg-amber-100 text-amber-800' : 'bg-[#075E54]/10 text-[#075E54]'
                          }`}
                        >
                          {isGroup ? <Users className="w-3.5 h-3.5" /> : primaryName.slice(0, 1).toUpperCase()}
                        </div>
                        <span className="font-bold text-xs text-gray-900 truncate">
                          {primaryName}
                        </span>
                      </div>
                      {formattedTime && (
                        <span className="text-[10px] font-medium text-gray-400 shrink-0">
                          {formattedTime}
                        </span>
                      )}
                    </div>

                    <div className="flex items-center justify-between gap-2 text-[11px] text-gray-500 font-mono mb-1">
                      <span className="truncate">
                        {isGroup ? 'Group Conversation' : c.phone_number || 'Direct Message'}
                      </span>
                      <span
                        className={`px-1.5 py-0.2 rounded text-[9px] uppercase font-semibold shrink-0 ${
                          isGroup
                            ? 'bg-amber-50 text-amber-700 border border-amber-200/50'
                            : isLid
                            ? 'bg-blue-50 text-blue-700 border border-blue-200/50'
                            : 'bg-gray-100 text-gray-600 border border-gray-200/50'
                        }`}
                      >
                        {isGroup ? 'Group' : isLid ? 'LID' : 'Direct'}
                      </span>
                    </div>

                    <p className="text-xs text-gray-600 truncate italic">
                      {c.last_message_preview ? `"${c.last_message_preview}"` : 'No messages'}
                    </p>
                  </button>
                );
              })
            )}
          </div>
        </div>

        {/* ========================================================= */}
        {/* SECTION 2: CHAT VIEWER (Mobile Full-Screen & Desktop Flex) */}
        {/* ========================================================= */}
        <div
          className={`absolute inset-0 min-h-0 min-w-0 flex flex-col bg-[#EFEAE2] transition-transform duration-200 ease-out lg:static lg:inset-auto lg:flex-1 lg:translate-x-0 lg:visible lg:flex ${
            mobileView === 'chat' ? 'translate-x-0 visible' : 'translate-x-full invisible'
          }`}
        >
          {/* Chat Header */}
          <div className="h-16 px-3 sm:px-4 bg-[#F0F2F5] border-b border-gray-200 flex items-center justify-between shrink-0">
            <div className="flex items-center gap-2 sm:gap-3 min-w-0 flex-1">
              {/* Mobile Back Button to return to conversation list */}
              <button
                type="button"
                onClick={() => setMobileView('list')}
                className="lg:hidden shrink-0 min-w-[44px] min-h-[44px] -ml-1 flex items-center justify-center rounded-lg text-gray-700 hover:bg-gray-200/70 active:bg-gray-300 transition-colors cursor-pointer"
                aria-label="Back to conversation list"
              >
                <ChevronLeft className="w-6 h-6 text-gray-700" />
              </button>

              {activeCustomer ? (
                (() => {
                  const isGroup = activeCustomer.contact_type === 'group' || activeCustomer.whatsapp_id?.endsWith('@g.us');
                  const isLid = activeCustomer.whatsapp_id?.endsWith('@lid');
                  const primaryName = getCustomerDisplayName(activeCustomer);

                  return (
                    <div className="flex items-center gap-2.5 truncate min-w-0">
                      <div
                        className={`w-9 h-9 sm:w-10 sm:h-10 rounded-full flex items-center justify-center font-bold text-xs sm:text-sm shrink-0 ${
                          isGroup ? 'bg-amber-100 text-amber-800' : 'bg-[#075E54]/10 text-[#075E54]'
                        }`}
                      >
                        {isGroup ? <Users className="w-4 h-4 sm:w-5 sm:h-5" /> : primaryName.slice(0, 2).toUpperCase()}
                      </div>
                      <div className="truncate min-w-0">
                        <div className="flex items-center gap-1.5 truncate">
                          <h3 className="font-bold text-xs sm:text-sm text-gray-900 truncate">
                            {primaryName}
                          </h3>
                          <span
                            className={`px-1.5 py-0.2 rounded text-[9px] uppercase font-semibold shrink-0 ${
                              isGroup ? 'bg-amber-100 text-amber-800' : isLid ? 'bg-blue-100 text-blue-800' : 'bg-gray-200 text-gray-700'
                            }`}
                          >
                            {isGroup ? 'Group' : isLid ? 'LID' : 'Direct'}
                          </span>
                        </div>
                        <div className="flex items-center gap-1.5 text-[11px] text-gray-500 truncate">
                          <span className="font-mono text-gray-600 truncate">
                            {isGroup
                              ? activeCustomer.whatsapp_id
                              : activeCustomer.phone_number || (isLid ? 'Unknown number' : activeCustomer.whatsapp_id)}
                          </span>
                          <span className="hidden sm:inline">•</span>
                          <span className="text-emerald-800 font-medium truncate hidden sm:inline">
                            Rep: {selectedSalesperson?.name}
                          </span>
                        </div>
                      </div>
                    </div>
                  );
                })()
              ) : (
                <div className="text-xs text-gray-500 italic">
                  Select a customer thread to inspect conversation.
                </div>
              )}
            </div>

            <div className="flex items-center gap-1 sm:gap-2 shrink-0">
              <span
                className={`hidden sm:inline-flex items-center gap-1.5 text-[10px] uppercase font-bold px-2.5 py-1 rounded-full border ${
                  sseStatus === 'connected'
                    ? 'text-emerald-800 bg-emerald-100 border-emerald-200'
                    : 'text-amber-800 bg-amber-100 border-amber-200'
                }`}
              >
                <span
                  className={`w-1.5 h-1.5 rounded-full ${
                    sseStatus === 'connected' ? 'bg-emerald-600 animate-pulse' : 'bg-amber-600'
                  }`}
                />
                {sseStatus === 'connected' ? 'Live Updates' : 'Reconnecting'}
              </span>

              {activeCustomer && messages.length > 0 && (
                <button
                  type="button"
                  onClick={handleExportTranscript}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-gray-300 bg-white text-gray-700 hover:bg-gray-100 text-[11px] font-semibold transition-colors cursor-pointer min-h-[36px]"
                  title="Export loaded conversation to CSV"
                >
                  <Download className="w-3.5 h-3.5 text-[#075E54]" />
                  <span className="hidden md:inline">Export CSV</span>
                </button>
              )}

              {/* Mobile Info Button (Opens Customer Details Drawer on Mobile) */}
              {activeCustomer && (
                <button
                  type="button"
                  onClick={() => setMobileDetailsOpen(true)}
                  className="lg:hidden min-w-[44px] min-h-[44px] flex items-center justify-center rounded-lg border border-gray-300 bg-white text-gray-700 hover:bg-gray-100 active:bg-gray-200 transition-colors cursor-pointer"
                  title="View Customer Details"
                  aria-label="View Customer Details"
                >
                  <Info className="w-4 h-4 text-[#075E54]" />
                </button>
              )}

              {/* Desktop Toggle Details Pane Button */}
              <button
                type="button"
                onClick={() => setShowDetailsPane(!showDetailsPane)}
                className="hidden lg:flex p-1.5 rounded-lg border border-gray-300 bg-white text-gray-600 hover:bg-gray-100 transition-colors cursor-pointer min-h-[36px] min-w-[36px] items-center justify-center"
                title={showDetailsPane ? 'Hide Details' : 'Show Details'}
                aria-label="Toggle details pane"
              >
                {showDetailsPane ? (
                  <PanelRightClose className="w-4 h-4" />
                ) : (
                  <PanelRightOpen className="w-4 h-4" />
                )}
              </button>
            </div>
          </div>

          {/* Chat Message Scrollable Viewport */}
          <div
            ref={chatContainerRef}
            onScroll={handleScroll}
            className="flex-1 min-h-0 p-3 sm:p-4 overflow-y-auto overscroll-contain space-y-3"
          >
            {/* Top Security & Encryption Notice */}
            <div className="text-center my-1">
              <span className="bg-white/90 text-gray-600 text-[10px] px-3 py-1 rounded-full shadow-2xs uppercase tracking-wider font-semibold border border-gray-200/80 inline-flex items-center gap-1.5">
                <Lock className="w-3 h-3 text-[#075E54]" />
                Secure session • Read-only viewer
              </span>
            </div>

            {/* Load older messages button if available */}
            {messagePagination.page < messagePagination.totalPages && (
              <div className="text-center pt-1 pb-2">
                <button
                  type="button"
                  onClick={handleLoadOlder}
                  disabled={loadingOlder}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-white text-gray-700 text-xs font-semibold border border-gray-300 shadow-2xs hover:bg-gray-50 active:bg-gray-100 transition-colors cursor-pointer min-h-[36px]"
                >
                  <ChevronUp className={`w-3.5 h-3.5 ${loadingOlder ? 'animate-spin' : ''}`} />
                  <span>{loadingOlder ? 'Loading older...' : 'Load older messages'}</span>
                </button>
              </div>
            )}

            {loadingMessages ? (
              <div className="p-16 flex flex-col items-center justify-center gap-2">
                <div className="w-8 h-8 border-3 border-emerald-200 border-t-[#075E54] rounded-full animate-spin" />
                <span className="text-xs text-gray-500">Loading conversation history...</span>
              </div>
            ) : messages.length === 0 ? (
              <div className="p-12 sm:p-16 text-center text-gray-500 text-xs leading-relaxed max-w-sm mx-auto">
                <MessageSquare className="w-8 h-8 text-gray-400 mx-auto mb-2" />
                No messages logged yet in this thread. Incoming and outgoing messages will appear here in real-time as they occur.
              </div>
            ) : (
              messages.map((msg, index) => {
                const currentDate = new Date(msg.message_timestamp).toLocaleDateString([], {
                  month: 'short',
                  day: 'numeric',
                  year: 'numeric',
                });
                const prevDate =
                  index > 0
                    ? new Date(messages[index - 1].message_timestamp).toLocaleDateString([], {
                        month: 'short',
                        day: 'numeric',
                        year: 'numeric',
                      })
                    : null;
                const showDateSeparator = currentDate !== prevDate;

                return (
                  <React.Fragment key={msg.id}>
                    {showDateSeparator && (
                      <div className="text-center my-3">
                        <span className="bg-white/80 text-gray-600 text-[10px] font-semibold px-2.5 py-0.5 rounded-md shadow-2xs border border-gray-200">
                          {currentDate}
                        </span>
                      </div>
                    )}
                    <MessageBubble
                      message={msg}
                      repName={selectedSalesperson?.name}
                      customerName={getCustomerDisplayName(activeCustomer)}
                      isGroup={activeCustomer?.contact_type === 'group' || activeCustomer?.whatsapp_id?.endsWith('@g.us')}
                      onOpenMedia={(mediaInfo) =>
                        setActiveMediaModal({
                          isOpen: true,
                          mediaId: mediaInfo.mediaId,
                          fileName: mediaInfo.fileName,
                          mimeType: mediaInfo.mimeType,
                        })
                      }
                    />
                  </React.Fragment>
                );
              })
            )}

            <div ref={messagesEndRef} />
          </div>

          {/* Strict Read-Only Footer Banner */}
          <div className="p-2.5 sm:p-3 bg-[#F0F2F5] border-t border-gray-200 flex items-center justify-between text-xs text-gray-500 shrink-0">
            <div className="flex items-center gap-2">
              <Lock className="w-4 h-4 text-[#075E54] shrink-0" />
              <span className="font-semibold text-gray-700">
                Read-Only Mode:
              </span>
              <span className="text-gray-500 hidden sm:inline">
                Direct message composition, replying, and editing are disabled by design.
              </span>
              <span className="text-gray-500 sm:hidden text-[11px]">
                Monitoring only
              </span>
            </div>
          </div>
        </div>

        {/* ========================================================= */}
        {/* SECTION 3: DESKTOP DETAILS COLUMN (lg: visible)           */}
        {/* ========================================================= */}
        {showDetailsPane && (
          <div className="hidden lg:flex w-60 xl:w-80 border-l border-gray-200 bg-white flex-col overflow-y-auto shrink-0 animate-fadeIn">
            <div className="p-4 border-b border-gray-100 flex items-center justify-between shrink-0">
              <h4 className="font-bold text-xs text-gray-900 uppercase tracking-wider flex items-center gap-1.5">
                <Info className="w-4 h-4 text-[#075E54]" />
                <span>Contact Details</span>
              </h4>
              <button
                type="button"
                onClick={() => setShowDetailsPane(false)}
                className="p-1 rounded-md text-gray-400 hover:text-gray-600 hover:bg-gray-100 cursor-pointer"
                aria-label="Close contact details"
              >
                <PanelRightClose className="w-4 h-4" />
              </button>
            </div>

            {renderCustomerDetailsContent(activeCustomer)}
          </div>
        )}
      </div>

      {/* ========================================================= */}
      {/* MOBILE CUSTOMER DETAILS MODAL / SLIDE-OVER DRAWER          */}
      {/* ========================================================= */}
      {mobileDetailsOpen && (
        <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-0 sm:p-4 bg-black/60 backdrop-blur-xs lg:hidden animate-fadeIn">
          <div className="bg-white rounded-t-2xl sm:rounded-2xl shadow-2xl border border-gray-200 w-full sm:max-w-md max-h-[85vh] flex flex-col overflow-hidden animate-slideUp">
            {/* Modal Header */}
            <div className="h-14 px-4 bg-[#075E54] text-white flex items-center justify-between shrink-0">
              <div className="flex items-center gap-2">
                <Info className="w-4 h-4 text-[#25D366]" />
                <h3 className="font-bold text-sm">Customer Details</h3>
              </div>
              <button
                type="button"
                onClick={() => setMobileDetailsOpen(false)}
                className="min-w-[44px] min-h-[44px] -mr-2 flex items-center justify-center rounded-lg text-emerald-100 hover:text-white hover:bg-white/10 transition-colors cursor-pointer"
                aria-label="Close details"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Modal Body */}
            <div className="overflow-y-auto flex-1 pb-4">
              {renderCustomerDetailsContent(activeCustomer)}
            </div>
          </div>
        </div>
      )}

      {/* Media Lightbox Viewer Modal */}
      <MediaViewerModal
        isOpen={activeMediaModal.isOpen}
        mediaId={activeMediaModal.mediaId}
        fileName={activeMediaModal.fileName}
        mimeType={activeMediaModal.mimeType}
        onClose={() =>
          setActiveMediaModal({
            isOpen: false,
            mediaId: null,
            fileName: '',
            mimeType: '',
          })
        }
      />
    </div>
  );
}
