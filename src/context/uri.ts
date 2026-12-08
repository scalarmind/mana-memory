const segmentPattern = /^[A-Za-z0-9._~-]{1,120}$/u;

export function contextSegment(value: string): string {
  if (!segmentPattern.test(value) || value === '.' || value === '..') {
    throw new Error('The context path segment is not valid.');
  }
  return value;
}

export function contextUri(value: string): string {
  if (value === 'akh://') return value;
  if (!value.startsWith('akh://') || value.length > 1_000 || /[?#\\\s\u0000-\u001f]/u.test(value)) {
    throw new Error('The context URI is not valid.');
  }
  const directory = value.endsWith('/');
  const path = value.slice('akh://'.length, directory ? -1 : undefined);
  if (path === '') throw new Error('The context URI is not valid.');
  const segments = path.split('/');
  for (const segment of segments) contextSegment(segment);
  return `akh://${segments.join('/')}${directory ? '/' : ''}`;
}

export function joinContextUri(parent: string, segment: string, directory: boolean): string {
  const validParent = contextUri(parent);
  if (!validParent.endsWith('/')) throw new Error('The parent context URI must be a directory.');
  return contextUri(`${validParent}${contextSegment(segment)}${directory ? '/' : ''}`);
}
