export function groupInviteLink(base: string, token: string): string {
  return base + '#invite=' + encodeURIComponent(token);
}

export function groupInviteToken(value: string): string | undefined {
  return /#invite=([A-Za-z0-9_-]{43})(?=\s|$)/.exec(value)?.[1];
}
