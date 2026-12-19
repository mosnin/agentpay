/** Join class names, skipping falsy values. */
export function cn(...xs) {
  return xs.flat().filter(Boolean).join(" ");
}
