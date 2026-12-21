/**
 * Email delivery. Uses Resend when RESEND_API_KEY is configured. When it is not
 * configured, callers receive `{ sent: false, reason }` — nothing is faked.
 */
export function mailStatus() {
  if (process.env.RESEND_API_KEY) {
    return { provider: 'resend', configured: true, from: process.env.MAIL_FROM || 'AK FIND <onboarding@resend.dev>' };
  }
  return {
    provider: 'none',
    configured: false,
    reason: 'Set RESEND_API_KEY (and MAIL_FROM) in Settings → Environment variables to send real emails.',
  };
}

export async function sendMail({ to, subject, text, html }) {
  const status = mailStatus();
  if (!status.configured) {
    return { sent: false, reason: status.reason };
  }
  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: status.from,
        to: [to],
        subject,
        text,
        html: html || undefined,
      }),
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      return { sent: false, reason: `Email provider error (${res.status}): ${detail.slice(0, 300)}` };
    }
    return { sent: true };
  } catch (err) {
    return { sent: false, reason: `Email provider unreachable: ${err.message}` };
  }
}
