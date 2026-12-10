/**
 * Deterministic amplitude used by the fake Piper and by the tests. The first
 * character of the line selects a distinct constant sample value, so a test
 * can prove that a response contains the audio for *its* text.
 *
 * @param {string} text
 */
export function amplitudeFor(text) {
  const code = text.length > 0 ? text.charCodeAt(0) : 0;
  return (code % 1000) * 20 + 100;
}
