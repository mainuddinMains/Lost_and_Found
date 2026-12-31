export interface CodeSender {
  send(to: { channel: "email" | "phone"; address: string }, code: string): Promise<void>;
}

/**
 * Prints codes in the server log instead of sending them, for development only.
 * Before real people use the app, add senders for email (SMTP) and texts (such
 * as Twilio) that implement CodeSender, and use them in main.ts.
 */
export const consoleSender: CodeSender = {
  async send(to, code) {
    console.log(`[development] Sign-in code for ${to.address}: ${code}`);
  },
};
