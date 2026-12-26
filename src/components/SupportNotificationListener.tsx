
import { useEffect } from 'react';
import { supabase } from '@/lib/supabase';
import {
  notifySupportMessage,
  playSupportAlert,
} from '@/lib/supportNotifications';

type SupportRole = 'customer' | 'admin';

type IncomingMessage = {
  id: string;
  sender_role: string;
  body: string;
};

export function SupportNotificationListener({
  role,
}: {
  role: SupportRole;
}) {
  useEffect(() => {
    let channel: ReturnType<typeof supabase.channel> | null = null;
    let cancelled = false;

    // Prevent duplicate notifications during reconnections.
    const notifiedMessages = new Set<string>();

    const handleIncomingMessage = (
      message: IncomingMessage,
      expectedSender: SupportRole
    ) => {
      if (cancelled) return;
      if (message.sender_role !== expectedSender) return;
      if (!message.id || notifiedMessages.has(message.id)) return;

      notifiedMessages.add(message.id);

      const title =
        role === 'admin'
          ? 'New customer support message'
          : 'New reply from support';

      const preview =
        message.body?.trim().slice(0, 150) ||
        'You have received a new message.';

      try {
        notifySupportMessage(
          title,
          preview,
          `${role}-${message.id}`
        );

        playSupportAlert();
      } catch (error) {
        console.error('Support notification failed:', error);
      }

      // Keep the deduplication set bounded.
      if (notifiedMessages.size > 500) {
        const oldest = notifiedMessages.values().next().value;
        if (oldest) notifiedMessages.delete(oldest);
      }
    };

    const start = async () => {
      if (role === 'customer') {
        const {
          data: conversationId,
          error,
        } = await supabase.rpc('get_or_create_my_conversation');

        if (cancelled) return;

        if (error || !conversationId) {
          console.error(
            'Could not initialize customer notifications:',
            error
          );
          return;
        }

        channel = supabase
          .channel(
            `support-notifications-customer-${conversationId}`
          )
          .on(
            'postgres_changes',
            {
              event: 'INSERT',
              schema: 'public',
              table: 'support_messages',
              filter: `conversation_id=eq.${conversationId}`,
            },
            (payload) => {
              handleIncomingMessage(
                payload.new as IncomingMessage,
                'admin'
              );
            }
          )
          .subscribe((status, error) => {
            if (status === 'SUBSCRIBED') {
              console.info(
                'Customer support notifications connected.'
              );
            }

            if (
              status === 'CHANNEL_ERROR' ||
              status === 'TIMED_OUT'
            ) {
              console.error(
                'Customer notification subscription failed:',
                error
              );
            }
          });
      } else {
        channel = supabase
          .channel('support-notifications-admin')
          .on(
            'postgres_changes',
            {
              event: 'INSERT',
              schema: 'public',
              table: 'support_messages',
            },
            (payload) => {
              handleIncomingMessage(
                payload.new as IncomingMessage,
                'customer'
              );
            }
          )
          .subscribe((status, error) => {
            if (status === 'SUBSCRIBED') {
              console.info(
                'Admin support notifications connected.'
              );
            }

            if (
              status === 'CHANNEL_ERROR' ||
              status === 'TIMED_OUT'
            ) {
              console.error(
                'Admin notification subscription failed:',
                error
              );
            }
          });
      }
    };

    void start();

    return () => {
      cancelled = true;

      if (channel) {
        void supabase.removeChannel(channel);
      }
    };
  }, [role]);

  return null;
}
