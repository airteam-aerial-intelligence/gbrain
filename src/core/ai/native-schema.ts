/**
 * Native routes that enforce a JSON Schema on a chat reply. Anthropic does it
 * with `output_config.format`, on every model its recipe lists. A model id the
 * recipe does not list is not claimed: the SDK would answer it through a
 * forced tool call, or not enforce the schema at all.
 *
 * The gateway sends the schema on these routes only when the caller sets
 * `responseSchema.native`, because Anthropic accepts a narrower schema dialect
 * than an openai-compatible backend: every object is closed
 * (`additionalProperties: false`), and an open map would come back empty.
 */
import type { Recipe } from './types.ts';

export function enforcesNativeSchema(recipe: Recipe, modelId: string): boolean {
  return recipe.implementation === 'native-anthropic' && (recipe.touchpoints.chat?.models.includes(modelId) ?? false);
}
