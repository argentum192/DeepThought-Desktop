// Task packs are trusted local modules. User settings remain data, never executable code.
export function defineTask(spec) {
  if (!spec.id?.trim() || !spec.version?.trim() || !spec.question?.trim() || !spec.rubric?.trim())
    throw new Error('任务缺少标识、版本、题号或细则');
  if (!Array.isArray(spec.grades) || !spec.grades.length) throw new Error('任务缺少分数档');
  const ids = new Set(),
    points = new Set();
  for (const grade of spec.grades) {
    if (
      typeof grade.id !== 'string' ||
      !grade.id.trim() ||
      grade.id === spec.abstainId ||
      ids.has(grade.id) ||
      !Number.isFinite(grade.points) ||
      grade.points < 0 ||
      points.has(grade.points) ||
      typeof grade.description !== 'string' ||
      !grade.description.trim()
    )
      throw new Error('任务分数档无效或重复');
    ids.add(grade.id);
    points.add(grade.points);
  }
  if (
    typeof spec.abstainId !== 'string' ||
    !spec.abstainId.trim() ||
    !spec.abstainDescription?.trim()
  )
    throw new Error('任务缺少无法判分档');
  if (
    !['decision', 'review', 'problemReview'].every(
      (key) => typeof spec.prompts?.[key] === 'string' && spec.prompts[key].trim(),
    )
  )
    throw new Error('任务缺少模型说明');
  if (
    !Array.isArray(spec.zeroBases) ||
    !spec.zeroBases.length ||
    new Set(spec.zeroBases).size !== spec.zeroBases.length ||
    spec.zeroBases.some((key) => typeof key !== 'string' || !key.trim())
  )
    throw new Error('任务零分信号无效');
  if (typeof spec.zeroException !== 'function') throw new Error('任务缺少零分规则处理器');
  if (spec.scoringPoints !== undefined && !Array.isArray(spec.scoringPoints))
    throw new Error('任务得分点列表无效');
  const scoringPoints = spec.scoringPoints || [];
  const pointIds = new Set();
  for (const point of scoringPoints) {
    if (
      !point ||
      typeof point.id !== 'string' ||
      !point.id.trim() ||
      pointIds.has(point.id) ||
      typeof point.label !== 'string' ||
      !point.label.trim() ||
      typeof point.instruction !== 'string' ||
      !point.instruction.trim() ||
      (point.points !== undefined && (!Number.isFinite(point.points) || point.points <= 0))
    )
      throw new Error('任务得分点配置无效或重复');
    pointIds.add(point.id);
  }
  for (const point of scoringPoints) {
    if (
      point.requires !== undefined &&
      (typeof point.requires !== 'string' ||
        point.requires === point.id ||
        !pointIds.has(point.requires))
    )
      throw new Error('任务得分点前置依赖无效');
  }
  return Object.freeze({
    ...spec,
    scoringPoints: Object.freeze(scoringPoints.map((point) => Object.freeze({ ...point }))),
    grades: Object.freeze(spec.grades.map((grade) => Object.freeze({ ...grade }))),
    prompts: Object.freeze({ ...spec.prompts }),
    zeroBases: Object.freeze([...spec.zeroBases]),
  });
}

export const classIds = (task) => [...task.grades.map((grade) => grade.id), task.abstainId];
export const criteriaFor = (task) =>
  Object.fromEntries([
    ...task.grades.map((grade) => [grade.id, grade.description]),
    [task.abstainId, task.abstainDescription],
  ]);
export function pointsFor(task, classId) {
  if (classId === task.abstainId) return null;
  const grade = task.grades.find((grade) => grade.id === classId);
  if (!grade) throw new Error('未知分数档');
  return grade.points;
}
export const allowsPoints = (task, points) => task.grades.some((grade) => grade.points === points);
