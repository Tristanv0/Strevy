import { WorkflowEntrypoint } from 'cloudflare:workers';
import { refreshShuttls } from './shuttls-refresh.js';

export class ShuttlsRefreshWorkflow extends WorkflowEntrypoint {
  async run(event, step) {
    // A limited upstream answer must not be retried by Workflows automatically.
    const result = await step.do('fetch-and-save-shuttls', {
      retries: { limit: 0, delay: '1 second', backoff: 'constant' }, timeout: '2 minutes',
    }, () => refreshShuttls(this.env));
    console.log('Shuttls refresh:', result.status);
    return result;
  }
}
