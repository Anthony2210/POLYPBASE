// The caller must enforce same origin before allowing this unscoped read.
export function emptyProfilePhotoResponse(route, pathname) {
  const request = route.request();
  if (
    pathname === '/api/profile/photo/' &&
    request.method() === 'GET' &&
    request.headers()['x-organization-id'] === undefined
  ) {
    return route.fulfill({ json: { url: null } });
  }
  return undefined;
}
