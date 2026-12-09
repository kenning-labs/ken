// Ken's character in the Thumbs construction: the Thumbs dome (CC0, DiceBear), round glasses, a smile.
// The agents are Thumbs faces; Ken is the one who wears glasses.
export const DOME = "M95 53.33C95 29.4 74.85 10 50 10S5 29.4 5 53.33V140h90V53.33Z";
export const SMILE = "M15.5 10c-5.07 0-9.3-5.23-8.37-5.88.93-.65 3.45 2.15 8.37 2.15 4.92 0 7.44-2.88 8.37-2.15.93.73-3.3 5.88-8.37 5.88Z";

/** Ken for an empty page, as an SVG string: the dome runs off the bottom like the agents' faces. */
export function kenCharacter(dark: boolean): string {
  const coat = dark ? "#7D9BEB" : "#2751B8", c = dark ? "#14161A" : "#FFFFFF", rim = dark ? 3.4 : 3.2;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><g transform="translate(-3 2) rotate(-6 50 70)"><path d="${DOME}" fill="${coat}"/><g transform="translate(29 33)"><g transform="translate(7 -4) rotate(-2 21 21)"><g transform="translate(0 2)" fill="none" stroke="${c}" stroke-linecap="round"><circle cx="10" cy="11" r="7.4" stroke-width="${rim}"/><ellipse cx="30.8" cy="10.6" rx="6.4" ry="7.4" stroke-width="${rim}"/><path d="M18.6 10Q21.5 6.7 24.5 9.6" stroke-width="2.6"/></g><g transform="translate(0 2)" fill="${c}"><circle cx="12" cy="10.4" r="2.6"/><circle cx="32.4" cy="10" r="2.2"/></g><g transform="translate(2.95 23.3) scale(1.1)"><path d="${SMILE}" fill="${c}"/></g></g></g></g></svg>`;
}
