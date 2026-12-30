/**
 * The Slack channel that belongs to a page: the first `slack_channels` entry in the frontmatter of the page itself, or
 * of the nearest page above it in the slug (`projects/a/design` uses the channel of `projects/a`). Initiative pages
 * carry that field; once a finished initiative has released its channels, they no longer count.
 */
import type { BrainEngine } from '../engine.ts';
import { readsSlack, slackChannelsOf } from '../initiatives/store.ts';

export async function pageSlackChannel(engine: BrainEngine, slug: string, sourceId: string): Promise<string | null> {
  for (let parts = slug.split('/').filter(Boolean); parts.length > 0; parts = parts.slice(0, -1)) {
    const page = await engine.getPage(parts.join('/'), { sourceId });
    const frontmatter = (page?.frontmatter ?? {}) as Record<string, unknown>;
    const [channel] = slackChannelsOf(frontmatter);
    if (channel) return readsSlack(frontmatter) ? channel : null;
  }
  return null;
}
