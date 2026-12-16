# Google Vertex AI

GBrain can reach Gemini through Vertex AI instead of an AI Studio API key:
model strings `vertex:<model>`, such as `vertex:gemini-embedding-2` for
embeddings and `vertex:gemini-3.8-flash` for chat. The models, dimensions and
input limits are the same as for [Google Gemini](google.md); only the endpoint
(`aiplatform.googleapis.com`) and the authorization differ.

**Say to your agent:** *"Use Vertex AI for embeddings in project acme-example, EU multi-region."*

## Why Vertex

- **No stored secret.** Requests carry short-lived OAuth tokens minted from
  Application Default Credentials (ADC). On Cloud Run, GKE or Compute Engine
  that is the workload's service account; nothing goes into an env variable
  or a secret store, so there is no key to leak.
- **Google Cloud controls.** Access is an IAM role you can audit and revoke,
  calls appear in Cloud Audit Logs under the calling identity, and a
  multi-region (`eu`, `us`) or regional location keeps processing there.

## Setup

1. Enable the Vertex AI API (`aiplatform.googleapis.com`) in the project.
2. Grant the identity gbrain runs as `roles/aiplatform.user` on the project.
3. Provide ADC: nothing to do on Google Cloud compute; locally run
   `gcloud auth application-default login`, or point
   `GOOGLE_APPLICATION_CREDENTIALS` at a credentials file.
4. Configure gbrain:

```bash
export GOOGLE_VERTEX_PROJECT=acme-example
export GOOGLE_VERTEX_LOCATION=eu   # optional, default: global
gbrain init --embedding-model vertex:gemini-embedding-2 --embedding-dimensions 768
```

`GOOGLE_VERTEX_LOCATION` accepts any Vertex location that serves the model:
`global`, the multi-regions `eu` and `us`, or a region such as `europe-west4`.
Not every region serves every model (a region without the model answers 404
"Publisher model ... was not found"); `global` serves every Gemini model and
`eu` / `us` keep processing inside that geography.

## Moving from `google:`

`vertex:gemini-embedding-2` and `google:gemini-embedding-2` name the same
Google model. gbrain still treats a provider change as a new embedding
identity: move with `gbrain migrate embeddings --to vertex:gemini-embedding-2
--dim <N> --dry-run` first, which shows what would be re-embedded.

## Pricing

Embedding estimates use the Gemini API rates, which Vertex charges for
`gemini-embedding-001` and `gemini-embedding-2` text input. Chat models on
Vertex have no built-in price; under a cost cap, register the rate from the
Vertex pricing page with `gbrain pricing set` (the refusal message names the
exact command).

## Limits

- `gemini-embedding-2` takes one value per Vertex request (`:embedContent`);
  the SDK fans a batch out into single requests.
- Embedded engines (`openEngine`) cannot use this provider: it authorizes with
  the process's own credentials, not with values an engine is given.
