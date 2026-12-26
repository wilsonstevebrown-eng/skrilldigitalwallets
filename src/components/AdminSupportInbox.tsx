import { useCallback, useEffect, useRef, useState } from 'react';
import { Bell, FileText, Headphones, ImagePlus, Loader2, Paperclip, Search, Send, UserCheck, X } from 'lucide-react';
import { supabase } from '@/lib/supabase';
import { formatDate, formatStatus, type AdminSupportConversation, type SupportMessage } from '@/lib/types';
import {
  addSupportAttachmentUrls, MAX_SUPPORT_ATTACHMENT_BYTES, SUPPORT_ATTACHMENT_ACCEPT,
  uploadSupportAttachment, validateSupportAttachment, type SupportMessageWithAttachment,
} from '@/lib/supportAttachments';
import {
  enableSupportNotifications,
  SUPPORT_NOTIFICATION_EVENT,
} from '@/lib/supportNotifications';

type StatusFilter = 'all' | 'open' | 'waiting_for_customer' | 'resolved';

const statusFilters: { value: StatusFilter; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'open', label: 'Open' },
  { value: 'waiting_for_customer', label: 'Waiting' },
  { value: 'resolved', label: 'Resolved' },
];

export function AdminSupportInbox({ adminId }: { adminId: string }) {
  const [conversations, setConversations] = useState<AdminSupportConversation[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [messages, setMessages] = useState<SupportMessageWithAttachment[]>([]);
  const [file, setFile] = useState<File | null>(null);
  const [notificationsEnabled, setNotificationsEnabled] = useState(
    typeof window !== 'undefined' &&
      'Notification' in window &&
      Notification.permission === 'granted'
  );
  const fileRef = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState('');
  const [isBusy, setIsBusy] = useState(false);
  const [isLoadingList, setIsLoadingList] = useState(true);
  const [isLoadingMsgs, setIsLoadingMsgs] = useState(false);
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [error, setError] = useState('');
  const [customerOnline, setCustomerOnline] = useState(false);
  const [customerTyping, setCustomerTyping] = useState(false);
  const [notificationToast, setNotificationToast] = useState<{
    title: string;
    body: string;
  } | null>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const liveChannelRef = useRef<ReturnType<typeof supabase.channel> | null>(null);
  const typingTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const remoteTypingTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const typingActiveRef = useRef(false);
  const toastTimerRef = useRef<number | null>(null);

  const publishTyping = (isTyping: boolean) => {
    const channel = liveChannelRef.current;
    if (!channel) return;
    void channel.send({
      type: 'broadcast',
      event: 'typing',
      payload: { role: 'admin', isTyping },
    });
  };

  const stopTyping = () => {
    if (typingTimeoutRef.current) {
      clearTimeout(typingTimeoutRef.current);
      typingTimeoutRef.current = null;
    }
    if (typingActiveRef.current) {
      typingActiveRef.current = false;
      publishTyping(false);
    }
  };

  const handleDraftChange = (value: string) => {
    setDraft(value);
    if (!liveChannelRef.current) return;

    if (value.trim() && !typingActiveRef.current) {
      typingActiveRef.current = true;
      publishTyping(true);
    }

    if (typingTimeoutRef.current) clearTimeout(typingTimeoutRef.current);

    if (!value.trim()) {
      stopTyping();
      return;
    }

    typingTimeoutRef.current = setTimeout(stopTyping, 1600);
  };

  const loadConversations = useCallback(async () => {
    const { data, error: rpcError } = await supabase.rpc('admin_list_support_conversations');
    if (rpcError) { setError('Could not load support inbox.'); setIsLoadingList(false); return; }
    setConversations((data ?? []) as unknown as AdminSupportConversation[]);
    setIsLoadingList(false);
  }, []);

  useEffect(() => { void loadConversations(); }, [loadConversations]);

  // Show an in-app banner whenever the support notification service receives a message.
  useEffect(() => {
    const handleSupportNotification = (event: Event) => {
      const detail = (event as CustomEvent<{
        title?: string;
        body?: string;
      }>).detail;

      if (!detail) return;

      setNotificationToast({
        title: detail.title || 'New support message',
        body: detail.body || 'You have received a new support message.',
      });

      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }

      toastTimerRef.current = window.setTimeout(() => {
        setNotificationToast(null);
        toastTimerRef.current = null;
      }, 7000);
    };

    window.addEventListener(
      SUPPORT_NOTIFICATION_EVENT,
      handleSupportNotification
    );

    return () => {
      window.removeEventListener(
        SUPPORT_NOTIFICATION_EVENT,
        handleSupportNotification
      );

      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
        toastTimerRef.current = null;
      }
    };
  }, []);

  // Realtime: refresh conversation list when any conversation or message changes
  useEffect(() => {
    const channel = supabase.channel('admin-support-inbox')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'support_conversations' }, () => { void loadConversations(); })
      .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'support_messages' }, (payload) => {
        void loadConversations();
      })
      .subscribe();
    return () => { void supabase.removeChannel(channel); };
  }, [loadConversations]);

  const loadMessages = async (convId: string) => {
    setIsLoadingMsgs(true);
    const { data, error: msgError } = await supabase.rpc('my_support_messages', { p_conversation_id: convId });
    if (msgError) { setError('Could not load messages.'); setIsLoadingMsgs(false); return; }
    setMessages(await addSupportAttachmentUrls((data ?? []) as unknown as SupportMessageWithAttachment[]));
    setIsLoadingMsgs(false);
    void supabase.rpc('mark_conversation_read', { p_conversation_id: convId, p_as_role: 'admin' });
    void loadConversations();
  };

  // Shared per-conversation channel: database messages, typing broadcasts and online presence.
  useEffect(() => {
    if (!selectedId) return;
    setCustomerOnline(false);
    setCustomerTyping(false);

    const channel = supabase
      .channel(`support-live-${selectedId}`, {
        config: { presence: { key: `admin:${adminId}` } },
      })
      .on(
        'presence',
        { event: 'sync' },
        () => {
          const presence = channel.presenceState() as Record<
            string,
            Array<{ role?: string }>
          >;
          const participants = Object.values(presence).flat();
          setCustomerOnline(participants.some((participant) => participant.role === 'customer'));
        }
      )
      .on(
        'broadcast',
        { event: 'typing' },
        ({ payload }) => {
          if (payload?.role !== 'customer') return;
          const isTyping = Boolean(payload.isTyping);
          setCustomerTyping(isTyping);

          if (remoteTypingTimeoutRef.current) {
            clearTimeout(remoteTypingTimeoutRef.current);
            remoteTypingTimeoutRef.current = null;
          }

          if (isTyping) {
            remoteTypingTimeoutRef.current = setTimeout(
              () => setCustomerTyping(false),
              2600
            );
          }
        }
      )
      .on(
        'postgres_changes',
        {
          event: 'INSERT',
          schema: 'public',
          table: 'support_messages',
          filter: `conversation_id=eq.${selectedId}`,
        },
        async (payload) => {
          const newMsg = payload.new as SupportMessage;
          const [enriched] = await addSupportAttachmentUrls([newMsg]);
          setMessages((prev) =>
            prev.some((m) => m.id === enriched.id) ? prev : [...prev, enriched]
          );
          if (newMsg.sender_role === 'customer') {
            void supabase.rpc('mark_conversation_read', {
              p_conversation_id: selectedId,
              p_as_role: 'admin',
            });
            void loadConversations();
          }
        }
      )
      .subscribe((status) => {
        if (status === 'SUBSCRIBED') {
          void channel.track({
            user_id: adminId,
            role: 'admin',
            online_at: new Date().toISOString(),
          });
          liveChannelRef.current = channel;
        }
      });

    return () => {
      stopTyping();
      liveChannelRef.current = null;
      if (remoteTypingTimeoutRef.current) {
        clearTimeout(remoteTypingTimeoutRef.current);
        remoteTypingTimeoutRef.current = null;
      }
      void supabase.removeChannel(channel);
    };
  }, [selectedId, adminId]);

  useEffect(() => { bottomRef.current?.scrollIntoView({ behavior: 'smooth' }); }, [messages]);

  const handleSelect = (convId: string) => {
    setSelectedId(convId);
    setDraft('');
    setError('');
    void loadMessages(convId);
  };

  
const handleSend = async (event: React.FormEvent<HTMLFormElement>) => {
  event.preventDefault();

  const trimmed = draft.trim();

  if ((!trimmed && !file) || !selectedId || isBusy) return;

  setIsBusy(true);
  setError('');
  stopTyping();

  try {
    const attachmentPath = file
      ? await uploadSupportAttachment(file, selectedId)
      : null;

    const { data, error: sendError } = await supabase.rpc(
      'send_support_message',
      {
        p_conversation_id: selectedId,
        p_body: trimmed || (file ? `Attachment: ${file.name}` : ''),
        p_attachment_path: attachmentPath,
        p_attachment_name: file?.name ?? null,
        p_attachment_mime_type: file?.type ?? null,
      }
    );

    if (sendError) throw sendError;

    const [sent] = await addSupportAttachmentUrls([
      data as SupportMessageWithAttachment
    ]);

    setMessages((prev) =>
      prev.some((m) => m.id === sent.id)
        ? prev
        : [...prev, sent]
    );

    // Send customer email notification
    const { error: notificationError } =
      await supabase.functions.invoke(
        'send-notification',
        {
          body: {
            type: 'support_reply',
            messageId: sent.id,
          },
        }
      );

    if (notificationError) {
      console.error('Email notification failed:', notificationError);
      setError(
        'Your reply was saved, but the customer email notification failed.'
      );
    }

    setDraft('');
    setFile(null);

    if (fileRef.current) {
      fileRef.current.value = '';
    }

    void loadConversations();

  } catch (sendError) {
    setError(
      sendError instanceof Error
        ? sendError.message
        : 'Could not send your reply.'
    );
  } finally {
    setIsBusy(false);
  }
};


  const handleAssign = async (convId: string) => {
    const { error: assignError } = await supabase.rpc('admin_assign_conversation', { p_conversation_id: convId });
    if (assignError) { setError('Could not assign this conversation.'); return; }
    void loadConversations();
  };

  const handleStatusChange = async (convId: string, newStatus: 'open' | 'waiting_for_customer' | 'resolved') => {
    const { error: statusError } = await supabase.rpc('admin_set_conversation_status', { p_conversation_id: convId, p_status: newStatus });
    if (statusError) { setError('Could not update the status.'); return; }
    void loadConversations();
  };

  const filtered = conversations.filter((c) => {
    const matchesStatus = statusFilter === 'all' || c.status === statusFilter;
    const q = search.trim().toLowerCase();
    const matchesSearch = !q || c.customer_name.toLowerCase().includes(q) || c.customer_account_id.toLowerCase().includes(q) || c.customer_email.toLowerCase().includes(q);
    return matchesStatus && matchesSearch;
  });

  const selected = conversations.find((c) => c.id === selectedId) ?? null;
  const totalUnread = conversations.reduce((sum, c) => sum + (c.admin_unread_count || 0), 0);

  return (
    <section className="admin-section admin-support-section">
      {notificationToast && (
        <div
          role="alert"
          aria-live="assertive"
          style={{
            position: 'sticky',
            top: 10,
            zIndex: 1000,
            display: 'flex',
            alignItems: 'center',
            gap: 12,
            padding: 16,
            marginBottom: 12,
            borderRadius: 12,
            background: '#24134f',
            color: '#ffffff',
            boxShadow: '0 8px 24px rgba(0,0,0,0.2)',
          }}
        >
          <Bell size={22} />
          <div style={{ flex: 1, minWidth: 0 }}>
            <strong>{notificationToast.title}</strong>
            <p style={{ margin: '4px 0 0', fontSize: 13 }}>
              {notificationToast.body}
            </p>
          </div>
          <button
            type="button"
            onClick={() => setNotificationToast(null)}
            aria-label="Dismiss notification"
            style={{ color: 'inherit', background: 'transparent', border: 0, cursor: 'pointer' }}
          >
            <X size={18} />
          </button>
        </div>
      )}

      <div className="section-heading">
        <h2><Headphones size={20} /> Support Inbox <span className="support-conversation-count">{conversations.length} customer conversations</span></h2>
        {totalUnread > 0 && <span className="tab-badge">{totalUnread}</span>}
        <button
          type="button"
          className="support-notify-btn"
          onClick={async () => {
            const enabled = await enableSupportNotifications();
            setNotificationsEnabled(enabled);
          }}
        >
          <Bell size={14} />
          {notificationsEnabled ? 'Desktop notifications enabled' : 'Enable desktop notifications'}
        </button>
      </div>

      <div className="support-inbox-layout">
        {/* Conversation list */}
        <div className="support-inbox-list">
          <div className="support-inbox-toolbar">
            <div className="support-search">
              <Search size={16} />
              <input type="text" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search by name, ID, or email…" />
            </div>
            <div className="support-filter-row">
              {statusFilters.map((f) => (
                <button
                  key={f.value}
                  className={statusFilter === f.value ? 'support-filter-chip active' : 'support-filter-chip'}
                  onClick={() => setStatusFilter(f.value)}
                >
                  {f.label}
                </button>
              ))}
            </div>
          </div>

          <div className="support-inbox-items">
            {isLoadingList && <div className="support-chat-empty"><Loader2 size={24} className="spin" /><p>Loading inbox…</p></div>}
            {!isLoadingList && filtered.length === 0 && <div className="support-chat-empty"><p>No conversations match your filters.</p></div>}
            {!isLoadingList && filtered.map((c) => (
              <button
                key={c.id}
                className={selectedId === c.id ? 'support-inbox-item active' : 'support-inbox-item'}
                onClick={() => handleSelect(c.id)}
              >
                <div className="support-inbox-item-top">
                  <strong>{c.customer_name}</strong>
                  {(c.admin_unread_count || 0) > 0 && <span className="support-unread-dot">{c.admin_unread_count}</span>}
                </div>
                <small>{c.customer_account_id} · {c.customer_email}</small>
                <div className="support-inbox-item-preview">
                  <span className="support-inbox-last">{c.last_message ? (c.last_message.length > 48 ? c.last_message.slice(0, 48) + '…' : c.last_message) : 'No messages yet'}</span>
                  <span className="support-inbox-time">{formatDate(c.last_message_at)}</span>
                </div>
                <div className="support-inbox-item-tags">
                  <span className={`status-badge ${c.status === 'resolved' ? 'completed' : c.status === 'waiting_for_customer' ? 'pending' : 'open'}`}>{formatStatus(c.status)}</span>
                  {c.assigned_admin_name && <span className="support-assigned-tag"><UserCheck size={12} /> {c.assigned_admin_name}</span>}
                </div>
              </button>
            ))}
          </div>
        </div>

        {/* Conversation detail */}
        <div className="support-inbox-detail">
          {!selected && !isLoadingList && <div className="support-chat-empty"><Headphones size={42} /><p>Select a conversation to view and reply.</p></div>}
          {selected && (
            <>
              <div className="support-inbox-header">
                <div className="support-inbox-header-info">
                  <strong>{selected.customer_name}</strong>
                  <small>{selected.customer_account_id} · {selected.customer_email}</small>
                  <small
                    aria-live="polite"
                    style={{ display: 'block', marginTop: 4, color: customerOnline ? '#16834A' : '#777' }}
                  >
                    {customerTyping ? 'Customer is typing…' : customerOnline ? 'Customer is online' : 'Customer is offline'}
                  </small>
                </div>
                <div className="support-inbox-header-actions">
                  <span className={`status-badge ${selected.status === 'resolved' ? 'completed' : selected.status === 'waiting_for_customer' ? 'pending' : 'open'}`}>{formatStatus(selected.status)}</span>
                  {selected.assigned_admin_name ? (
                    <span className="support-assigned-tag"><UserCheck size={13} /> {selected.assigned_admin_name}</span>
                  ) : (
                    <button className="admin-action-btn" onClick={() => handleAssign(selected.id)}>Assign to me</button>
                  )}
                </div>
              </div>

              <div className="support-inbox-status-row">
                <span>Set status:</span>
                <button className={selected.status === 'open' ? 'support-filter-chip active' : 'support-filter-chip'} onClick={() => handleStatusChange(selected.id, 'open')} disabled={selected.status === 'open'}>Open</button>
                <button className={selected.status === 'waiting_for_customer' ? 'support-filter-chip active' : 'support-filter-chip'} onClick={() => handleStatusChange(selected.id, 'waiting_for_customer')} disabled={selected.status === 'waiting_for_customer'}>Waiting</button>
                <button className={selected.status === 'resolved' ? 'support-filter-chip active' : 'support-filter-chip'} onClick={() => handleStatusChange(selected.id, 'resolved')} disabled={selected.status === 'resolved'}>Resolved</button>
              </div>

              <div className="support-chat-messages admin">
                {isLoadingMsgs && <div className="support-chat-empty"><Loader2 size={24} className="spin" /><p>Loading messages…</p></div>}
                {!isLoadingMsgs && messages.map((msg) => {
                  const isMine = msg.sender_role === 'admin';
                  return (
                    <div key={msg.id} className={`support-msg ${isMine ? 'mine' : 'theirs'}`}>
                      <div className="support-msg-bubble">
                        {msg.body}
                        {msg.attachment_url && (
                          <a className="support-attachment" href={msg.attachment_url} target="_blank" rel="noreferrer">
                            {msg.attachment_mime_type?.startsWith('image/') ? <img src={msg.attachment_url} alt={msg.attachment_name || 'Support attachment'} /> : <span><FileText size={18} /> {msg.attachment_name || 'Download attachment'}</span>}
                          </a>
                        )}
                      </div>
                      <div className="support-msg-time">{formatDate(msg.created_at)}</div>
                    </div>
                  );
                })}
                {customerTyping && (
                  <div
                    className="support-msg theirs"
                    aria-live="polite"
                    style={{ fontSize: 12, opacity: 0.75, padding: '4px 10px' }}
                  >
                    Customer is typing…
                  </div>
                )}
                <div ref={bottomRef} />
              </div>

              {file && <div className="support-file-preview"><Paperclip size={15} /> {file.name} <span>{(file.size / 1024 / 1024).toFixed(2)} MB</span><button type="button" onClick={() => setFile(null)} aria-label="Remove attachment"><X size={15} /></button></div>}
              <form className="support-chat-input-row" onSubmit={handleSend}>
                <input ref={fileRef} type="file" accept={SUPPORT_ATTACHMENT_ACCEPT} hidden onChange={(event) => {
                  const selectedFile = event.target.files?.[0];
                  if (!selectedFile) return;
                  const validationError = validateSupportAttachment(selectedFile);
                  if (validationError) { setError(validationError); return; }
                  setError('');
                  setFile(selectedFile);
                }} />
                <button type="button" className="support-attach-btn" onClick={() => fileRef.current?.click()} disabled={isBusy || selected.status === 'resolved'} aria-label="Attach a file"><ImagePlus size={19} /></button>
                <input
                  type="text"
                  value={draft}
                  onChange={(event) => handleDraftChange(event.target.value)}
                  placeholder={selected.status === 'resolved' ? 'This conversation is resolved' : 'Type your reply…'}
                  disabled={isBusy || selected.status === 'resolved'}
                />
                <button type="submit" className="support-send-btn" disabled={isBusy || (!draft.trim() && !file) || selected.status === 'resolved'}>
                  {isBusy ? <Loader2 size={18} className="spin" /> : <Send size={18} />}
                </button>
              </form>
              <p className="support-upload-hint">Images or PDF · Max {MAX_SUPPORT_ATTACHMENT_BYTES / 1024 / 1024} MB</p>
              {error && <p className="support-chat-error">{error}</p>}
            </>
          )}
        </div>
      </div>
    </section>
  );
}