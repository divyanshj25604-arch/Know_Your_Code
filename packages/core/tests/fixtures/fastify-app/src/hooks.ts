export function logRequest(req: { url: string }, _reply: unknown, done: () => void) {
  console.log(req.url);
  done();
}

export async function requireAuth(req: { headers: Record<string, string> }) {
  if (!req.headers.authorization) throw new Error('unauthorised');
}
