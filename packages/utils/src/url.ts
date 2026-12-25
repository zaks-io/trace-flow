/** Remove URL components that may contain credentials or other private values. */
export function scrubUrl(value: string): string {
  try {
    const url = new URL(value);
    url.search = '';
    url.hash = '';
    url.username = '';
    url.password = '';
    return url.toString();
  } catch {
    const withoutQueryOrFragment = value.split(/[?#]/, 1)[0]!;
    // Relative URLs and malformed hosts can still have userinfo in the authority.
    return withoutQueryOrFragment.replace(/^(\s*(?:[a-z][a-z\d+.-]*:)?[\\/]{2,})[^/\\]*@/i, '$1');
  }
}
