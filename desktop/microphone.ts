// Only the top-level workspace may request recording. Never extend this
// permission to embedded browser tabs, document frames or other origins.
export function workspaceMicrophone(origin: string, workspace: boolean, permission: string,
  details: { isMainFrame: boolean; requestingUrl?: string; mediaTypes?: string[]; mediaType?: string }) {
  if (!workspace || !origin || permission !== 'media' || !details.isMainFrame || !details.requestingUrl?.startsWith(origin + '/')) return false;
  return details.mediaTypes ? details.mediaTypes.length === 1 && details.mediaTypes[0] === 'audio' : details.mediaType === 'audio';
}
