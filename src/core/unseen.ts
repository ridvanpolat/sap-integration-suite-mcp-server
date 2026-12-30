/**
 * src/core/unseen.ts
 *
 * Characters that nobody sees, that look like a space, or that change the order or the line of what follows. A text
 * with them can say something else than it shows (https://trojansource.codes/).
 */

/** The numbers are letters and symbols that are blank by design: of Khitan, Braille, music and hieroglyphs. */
export const UNSEEN =
  /(?! )[\u{16FE4}\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}\p{Zs}\p{Default_Ignorable_Code_Point}\u{2800}\u{1D159}\u{13441}\u{13442}]/gu;

export const codePointOf = (character: string): string => (character.codePointAt(0) ?? 0).toString(16);

/** The text with a number in place of each of them. */
export const spelledOut = (text: string): string =>
  text.replace(UNSEEN, (character) => `\\u{${codePointOf(character)}}`);
