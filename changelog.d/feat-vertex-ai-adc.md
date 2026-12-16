**Gemini through Google Vertex AI with no API key: `vertex:<model>` authorizes with Application Default Credentials (a Cloud Run / GKE service account, or `gcloud auth application-default login`).**

### Added
- New `vertex` provider for embeddings, query expansion and chat (`vertex:gemini-embedding-2`, `vertex:gemini-3.8-flash`, ...). It serves the same Gemini models and limits as `google:` (one shared touchpoint definition). Configure `GOOGLE_VERTEX_PROJECT` and optionally `GOOGLE_VERTEX_LOCATION` (default `global`); the caller needs `roles/aiplatform.user`.
- Embedding cost estimates price `vertex:gemini-embedding-001` / `-2` at the Gemini API rates; chat models on Vertex are registered with `gbrain pricing set` like any unpriced model.
- Thinking-off maps `vertex:` chat models exactly like `google:`. Embedded engines refuse the provider, since it authorizes with the process's own credentials.
