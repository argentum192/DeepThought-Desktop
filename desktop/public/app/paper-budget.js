import { buildExecutionPlan } from '../shared/execution-plan.js';
import { createBudgetControls, estimatePaperJobs, questionRange } from '../shared/batch-budget.js';

export function createPaperBudget({ state, getElement }) {
  const controls = createBudgetControls(getElement, 'paperBudget');
  const range = () => questionRange(buildExecutionPlan(state.config), state.config?.grading);
  function preview(plan, options) {
    controls.preview(estimatePaperJobs(plan.jobs, range()), options);
  }
  return {
    preview,
    start(plan, options) {
      preview(plan, options);
      return controls.validate();
    },
    beforePage(job) {
      const count = job.template?.questions?.length;
      controls.reserve(count ? count * range().max : 1);
      return true;
    },
    beforeDetectedPage(questions) {
      controls.reserve(questions.length * range().max);
      return true;
    },
    reset: controls.reset,
    setBusy(value) {
      controls.setBusy(value);
      controls.refresh();
    },
    dispose: controls.dispose,
  };
}
