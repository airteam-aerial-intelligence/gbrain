import type { Recipe } from '../types.ts';
import { VERTEX_LOCATION_ENV, VERTEX_PROJECT_ENV } from '../providers/google-vertex.ts';
import { GOOGLE_CHAT_TOUCHPOINT, GOOGLE_EMBEDDING_TOUCHPOINT, GOOGLE_EXPANSION_TOUCHPOINT } from './google.ts';

/**
 * Google Vertex AI: the Gemini models of the `google` recipe (same ids, same
 * vector spaces, same touchpoint data) behind Google Cloud IAM instead of an
 * AI Studio API key. Authorization is Application Default Credentials, so a
 * workload on Cloud Run / GKE / GCE runs as its service account with no secret
 * to store or leak. Client construction: src/core/ai/providers/google-vertex.ts.
 */
export const vertex: Recipe = {
  id: 'vertex',
  name: 'Google Vertex AI',
  tier: 'native',
  implementation: 'native-google-vertex',
  auth_env: {
    // The project is the only required setting; credentials come from ADC,
    // whose own variables (GOOGLE_APPLICATION_CREDENTIALS) gbrain does not own.
    required: [VERTEX_PROJECT_ENV],
    optional: [VERTEX_LOCATION_ENV],
    setup_url: 'https://cloud.google.com/docs/authentication/application-default-credentials',
  },
  // Vertex chat rates are not verified against the Gemini API rows, so the
  // chat and expansion models stay unpriced (register with `gbrain pricing
  // set`); the embedding models price through the vertex -> google alias.
  unpriced_models: [...new Set([...GOOGLE_CHAT_TOUCHPOINT.models, ...GOOGLE_EXPANSION_TOUCHPOINT.models])],
  touchpoints: {
    embedding: GOOGLE_EMBEDDING_TOUCHPOINT,
    expansion: GOOGLE_EXPANSION_TOUCHPOINT,
    chat: GOOGLE_CHAT_TOUCHPOINT,
  },
  setup_hint:
    `Set ${VERTEX_PROJECT_ENV} (and optionally ${VERTEX_LOCATION_ENV}, default global), grant the caller ` +
    'roles/aiplatform.user, and provide Application Default Credentials ' +
    '(the service account on Google Cloud, or `gcloud auth application-default login` locally).',
};
