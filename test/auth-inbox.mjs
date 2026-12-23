/** Synthetic bounded test sink. It never sends mail, persists secrets or accepts real recipients. */
export function syntheticAuthInbox() {
  const messages = [];
  return {
    ready: true,
    async enqueue(message) {
      if (!/^[^@\s]+@example\.test$/.test(message.to) || messages.length >= 100)
        throw Error("Synthetic inbox rejected recipient or capacity");
      messages.push(structuredClone(message));
    },
    take(kind, email) {
      const index = messages.findIndex((message) => message.kind === kind && message.to === email);
      if (index < 0) throw Error("Expected synthetic auth message missing");
      return messages.splice(index, 1)[0];
    },
    get size() {
      return messages.length;
    },
  };
}
export async function verifySyntheticAccount(auth, inbox, email, origin) {
  const mail = inbox.take("verification", email),
    token = new URLSearchParams(new URL(mail.url).hash.slice(1)).get("verify");
  const response = await auth.handler(
    new Request(origin + "/api/auth/email-otp/verify-email", {
      method: "POST",
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({ email, otp: token }),
    }),
  );
  if (response.status !== 200)
    throw Error(`Synthetic library verification failed (HTTP ${response.status})`);
}
