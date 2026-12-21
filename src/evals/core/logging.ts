/** Keep dataset IDs on one line and out of terminal and console format sequences. */
export function formatSampleId(id: string): string {
  return id.replace(
    /[%\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/gu,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`
  );
}
