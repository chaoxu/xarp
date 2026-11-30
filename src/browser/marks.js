import { syncSlideMarks } from './marks-lib.js';

export { syncSlideMarks };

if (!window.__xarpMarksHydrator) {
  window.__xarpMarksHydrator = syncSlideMarks;
  syncSlideMarks();
}
