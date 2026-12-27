export function previewMessageBody(body: string): string {
  const legacy = body.trim().match(/^\[\[gif(?:-meta)?:[^\n]*\]\][ \t]*\n?([\s\S]*)$/i);
  return legacy ? legacy[1].trim() || 'Attachment unavailable' : body;
}
