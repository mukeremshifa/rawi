import { Hono } from 'hono';
import { uuid } from '../../shared/contracts/workspace';
import {
  checkWrite,
  draftStart,
  draftWrite,
  feedbackInput,
  outlineWrite,
  questionWrite,
  suggestInput,
} from '../../shared/contracts/essays';
import * as essays from '../services/essays';
import { jsonInput, type BackendContext } from '../http';

export const essaysRoutes = new Hono<BackendContext>();
const ids = (c: { req: { param: (name: string) => string } }) =>
  [uuid.parse(c.req.param('id')), uuid.parse(c.req.param('assessmentId'))] as const;

essaysRoutes.get('/courses/:id/essays/:assessmentId', async c => {
  const [courseId, assessmentId] = ids(c);
  return c.json(await essays.essayView(c.get('socket'), c.get('workspaceId'), courseId, assessmentId));
});
essaysRoutes.put('/courses/:id/essays/:assessmentId/outline', async c => {
  const [courseId, assessmentId] = ids(c);
  const input = await jsonInput(c, outlineWrite);
  return c.json(await essays.saveOutline(c.get('socket'), c.get('workspaceId'), courseId, assessmentId, input));
});
/** The question the student is answering. */
essaysRoutes.put('/courses/:id/essays/:assessmentId/question', async c => {
  const [courseId, assessmentId] = ids(c);
  const input = await jsonInput(c, questionWrite);
  return c.json(await essays.saveQuestion(c.get('socket'), c.get('workspaceId'), courseId, assessmentId, input));
});
/** A suggested first outline from the course materials. It calls a model and saves nothing. */
essaysRoutes.post('/courses/:id/essays/:assessmentId/suggestion', async c => {
  const [courseId, assessmentId] = ids(c);
  const input = await jsonInput(c, suggestInput);
  return c.json(
    await essays.suggestOutline(
      c.env,
      c.get('socket'),
      c.get('workspaceId'),
      courseId,
      assessmentId,
      input.operationId,
    ),
  );
});
essaysRoutes.post('/courses/:id/essays/:assessmentId/drafts', async c => {
  const [courseId, assessmentId] = ids(c);
  const input = await jsonInput(c, draftStart);
  return c.json(await essays.startDraft(c.get('socket'), c.get('workspaceId'), courseId, assessmentId, input));
});
essaysRoutes.put('/essay-drafts/:id', async c =>
  c.json(
    await essays.writeDraft(
      c.get('socket'),
      c.get('workspaceId'),
      uuid.parse(c.req.param('id')),
      await jsonInput(c, draftWrite),
    ),
  ),
);
essaysRoutes.put('/essay-drafts/:id/check', async c =>
  c.json(
    await essays.saveCheck(
      c.get('socket'),
      c.get('workspaceId'),
      uuid.parse(c.req.param('id')),
      await jsonInput(c, checkWrite),
    ),
  ),
);
/** Tutor feedback on one paragraph of a finished draft. It calls a model and saves the feedback with the draft. */
essaysRoutes.post('/essay-drafts/:id/feedback', async c =>
  c.json(
    await essays.paragraphFeedback(
      c.env,
      c.get('socket'),
      c.get('workspaceId'),
      uuid.parse(c.req.param('id')),
      await jsonInput(c, feedbackInput),
    ),
  ),
);
