
export const SUPPORT_NOTIFICATION_EVENT =
  'skrilldigital-wallet:support-notification';

let audioContext: AudioContext | null = null;
let audioUnlocked = false;

export async function unlockSupportAlerts(): Promise<void> {
  if (typeof window === 'undefined') return;

  try {
    if (!audioContext) {
      audioContext = new AudioContext();
    }

    if (audioContext.state === 'suspended') {
      await audioContext.resume();
    }

    audioUnlocked = audioContext.state === 'running';
  } catch (error) {
    console.warn('Could not activate alert sound:', error);
  }
}

export async function enableSupportNotifications(): Promise<boolean> {
  if (
    typeof window === 'undefined' ||
    !('Notification' in window)
  ) {
    return false;
  }

  await unlockSupportAlerts();

  if (Notification.permission === 'granted') return true;
  if (Notification.permission === 'denied') return false;

  try {
    return (
      await Notification.requestPermission()
    ) === 'granted';
  } catch (error) {
    console.warn('Notification permission failed:', error);
    return false;
  }
}

export function notifySupportMessage(
  title: string,
  body: string,
  id: string
): void {
  if (typeof window === 'undefined') return;

  const messageBody =
    body || 'You have received a new support message.';

  window.dispatchEvent(
    new CustomEvent(SUPPORT_NOTIFICATION_EVENT, {
      detail: {
        title,
        body: messageBody,
        id,
      },
    })
  );

  if (
    !('Notification' in window) ||
    Notification.permission !== 'granted'
  ) {
    return;
  }

  try {
    const notification = new Notification(title, {
      body: messageBody,
      tag: `skrilldigital-wallet-support-${id}`,
      icon: '/favicon.ico',
      requireInteraction: true,
      silent: false,
    });

    notification.onclick = () => {
      window.focus();
      notification.close();
    };
  } catch (error) {
    console.warn('Desktop notification failed:', error);
  }
}

export function playSupportAlert(): void {
  if (
    typeof window === 'undefined' ||
    !audioContext ||
    !audioUnlocked ||
    audioContext.state !== 'running'
  ) {
    return;
  }

  try {
    const frequencies = [880, 1174, 880];

    frequencies.forEach((frequency, index) => {
      const start = audioContext!.currentTime + index * 0.19;

      const oscillator = audioContext!.createOscillator();
      const gain = audioContext!.createGain();

      oscillator.type = 'sine';
      oscillator.frequency.setValueAtTime(
        frequency,
        start
      );

      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.exponentialRampToValueAtTime(
        0.18,
        start + 0.02
      );
      gain.gain.exponentialRampToValueAtTime(
        0.0001,
        start + 0.16
      );

      oscillator.connect(gain);
      gain.connect(audioContext!.destination);

      oscillator.start(start);
      oscillator.stop(start + 0.17);
    });
  } catch (error) {
    console.warn('Support alert sound failed:', error);
  }
}

// Unlock audio on the first permitted user interaction.
if (typeof window !== 'undefined') {
  const unlock = () => {
    void unlockSupportAlerts();
  };

  window.addEventListener('pointerdown', unlock, {
    once: true,
  });

  window.addEventListener('keydown', unlock, {
    once: true,
  });

  window.addEventListener('touchstart', unlock, {
    once: true,
    passive: true,
  });
}
