import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { workerClient } from './client.mjs';

const client = workerClient(process.env.HH_SERVER || 'http://localhost:8080', process.env.HH_WORKER_CREDENTIAL);
const server = new McpServer({ name: 'helping-hands-worker', version: '2.0.0' });
const text = z.string();
const attempt = { task: text, attempt: text };

function tool(name, description, inputSchema, fn) {
  server.registerTool(name, { description, inputSchema }, async (input) => {
    try {
      const result = await fn(input);
      return { content: [{ type: 'text', text: JSON.stringify(result) }] };
    } catch (error) {
      return { isError: true, content: [{ type: 'text', text: error.message }] };
    }
  });
}

tool('register_worker', 'Exchange a one-time token and register this MCP session as a worker.', {
  token: text, name: text, auto: z.boolean().optional(), capabilities: z.array(text).optional(),
}, async (input) => ({ worker: (await client.register(input)).worker }));

tool('claim_task', 'Claim a task with its approved contract, pinned base, and isolated result branch.', {
  task: text.optional(),
}, (input) => client.call('claim', input));

tool('heartbeat', 'Renew an attempt and read pending instructions and task conversation.', {
  task: text.optional(), attempt: text.optional(),
}, (input) => client.call('heartbeat', input));

tool('report', 'Send activity, context metrics, a question, deviation, or instruction acknowledgment.', {
  ...attempt, type: z.enum(['progress', 'question', 'tool', 'context', 'compaction', 'deviation', 'ack']), text: text.optional(),
  command: text.optional(), status: z.enum(['applied', 'rejected']).optional(), material: z.boolean().optional(),
  used: z.number().optional(), limit: z.number().optional(), source: z.enum(['measured', 'estimated']).optional(),
  entries: z.array(z.object({ label: text, tokens: z.number().optional() })).optional(),
}, (input) => client.call('report', input));

tool('finish_task', 'Submit a Git commit for verification, report a failure, or submit verification results.', {
  ...attempt, outcome: z.enum(['success', 'failed', 'stopped']), summary: text, commit: text.optional(), branch: text.optional(),
  checks: z.array(z.object({ argv: z.array(text), exitCode: z.number(), output: text.optional() })).optional(),
  files: z.array(text).optional(), url: text.optional(),
}, (input) => client.call('finish', input));

tool('planning_inbox', 'Read planning turns assigned to this worker, including draft revision and conversation.', {},
  () => client.call('planning'));

tool('respond_planning', 'Post a question or update the draft and graph against the supplied revision.', {
  room: text, turn: text, revision: z.number().optional(), message: text.optional(), plan: text.optional(),
  tasks: z.array(z.object({
    key: text, title: text, prompt: text, needs: z.array(text).optional(),
    paths: z.array(text).optional(), checks: z.array(z.array(text)).optional(), review: z.boolean().optional(),
  })).optional(),
  done: z.boolean().optional(),
}, ({ room, ...input }) => client.call('planning/' + encodeURIComponent(room), input));

await server.connect(new StdioServerTransport());
