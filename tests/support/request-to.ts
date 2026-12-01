/**
 * tests/support/request-to.ts
 *
 * Request matcher for msw handlers. The origin is compared as a URL and only the path is a regular
 * expression, so a stub can never answer for another host.
 */

/** Matches requests to the origin of `base` whose path starts with the pattern `path`. */
export function requestTo(base: string, path: string): (info: { request: Request }) => boolean {
  const { origin } = new URL(base);
  const pattern = new RegExp(`^${path}`);
  return ({ request }) => {
    const url = new URL(request.url);
    return url.origin === origin && pattern.test(url.pathname);
  };
}
