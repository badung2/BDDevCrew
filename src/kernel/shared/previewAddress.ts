export const isLoopbackHost = (host: string): boolean => {
  const name = host.toLowerCase().replace(/\.$/, '');
  return name === 'localhost' || name.endsWith('.localhost') || name === '[::1]' || name === '::1' ||
    name === '0.0.0.0' || name === '[::]' || name === '::' || /^127\.(?:\d+\.){2}\d+$/.test(name) ||
    /^\[::ffff:7f[\da-f]{2}:/i.test(name);
};

export function isLoopbackUrl(raw: string): boolean {
  try { return isLoopbackHost(new URL(raw).hostname); }
  catch { return false; }
}
