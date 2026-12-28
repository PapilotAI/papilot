// The workspace draws the side-by-side switch beside its zoom control when it
// shows the PDF toolbar, and the viewer then leaves it out of its own bar.
export const REVIEW_LAYOUT_STATE = 'papilot:review:layout-state';
export const REVIEW_LAYOUT_COMMAND = 'papilot:review:layout-command';
export interface ReviewLayoutState { available: boolean; compare: boolean }
export type ReviewLayoutCommand = { type: 'claim' } | { type: 'compare'; compare: boolean };
