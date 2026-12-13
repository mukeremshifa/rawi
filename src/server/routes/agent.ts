import { Hono } from 'hono';
import { uuid } from '../../shared/contracts/workspace';
import { askAnswer, goalInput, goalPatch } from '../../shared/contracts/agent';
import { agentView, answerAsk, runAgentWith } from '../services/agent/loop';
import { notifications } from '../services/support';
import { later } from '../services/jobs';
import { createGoal, patchGoal } from '../services/agent/goals';
import { jsonInput, type BackendContext } from '../http';

export const agentRoutes = new Hono<BackendContext>();
agentRoutes.get('/agent', async c => c.json(await agentView(c.get('db'), c.get('workspaceId'))));
/**
 * The student asks Rawi to look now, or a new account's setup asks for its first plan once the
 * first reading is read. A run started less than a minute ago stands instead.
 */
agentRoutes.post('/agent/run', async c => {
  const trigger = c.req.query('trigger') === 'setup' ? 'setup' : 'student';
  const started = await runAgentWith(c.env, c.get('socket'), c.get('workspaceId'), trigger);
  return c.json({ started: !!started, view: await agentView(c.get('socket'), c.get('workspaceId')) });
});
agentRoutes.post('/courses/:id/goals', async c =>
  c.json(
    await createGoal(
      c.get('socket'),
      c.get('workspaceId'),
      uuid.parse(c.req.param('id')),
      await jsonInput(c, goalInput),
    ),
  ),
);
agentRoutes.patch('/goals/:id', async c =>
  c.json(
    await patchGoal(
      c.get('socket'),
      c.get('workspaceId'),
      uuid.parse(c.req.param('id')),
      await jsonInput(c, goalPatch),
    ),
  ),
);
/** A reply tapped on a question the agent asked. Rawi looks again after the response, with the reply. */
agentRoutes.post('/agent/asks/:id', async c => {
  const { reply } = await jsonInput(c, askAnswer);
  await answerAsk(c.get('socket'), c.get('workspaceId'), uuid.parse(c.req.param('id')), reply);
  later(c, { kind: 'agent', workspaceId: c.get('workspaceId'), trigger: 'student' });
  return c.json(await notifications(c.get('socket'), c.get('workspaceId')));
});
