# Team 23: Explainable AML Detection

**Scotiabank Anti-Money Laundering ML Competition**

An end-to-end anti-money-laundering system. It scores **61,410 bank customers** for money-laundering risk with unsupervised anomaly detection, then writes a **cited, regulator-grounded explanation** for every customer. Each explanation is produced by a retrieval-augmented LLM that runs vector search over AML regulatory guidance.

> Anomaly detectors are good at saying *who* looks unusual and bad at saying *why* in terms a compliance analyst can act on. This project closes that gap. Every risk score comes with the SHAP features behind it, the passages from FINTRAC, FFIEC and Basel Committee guidance that describe matching red flags, and a document-and-page citation for each claim.

<p align="center">
  <img src="docs/images/umap_individual.png" width="720" alt="UMAP projection of individual customers coloured by risk tier: Extremely High and High risk customers form a separate cluster">
  <br><sub>UMAP of the 24-feature space for 53k individual customers. The model's Extremely High / High tiers separate into a distinct behavioural cluster.</sub>
</p>

---

## System overview

The system has three parts. The detection model feeds the explainability layer; the Knowledge Library is the human-facing reference for the same AML domain knowledge.

```mermaid
flowchart LR
    subgraph T1["① AML Knowledge Library (React GUI)"]
        KB["7 typologies · 17 indicators<br/>22 feature mappings · 15 sources"]
    end

    subgraph T2["② Bad Actor Detection"]
        RAW["7 transaction channels<br/>+ KYC (≈5.9M txns)"] --> FE["100+ engineered features<br/>(statistical, flow, KYC-ratio, STFT)"]
        FE --> SEL["Correlation pruning →<br/>XGBoost + SHAP selection"]
        SEL --> IF["Isolation Forests<br/>individual · business"]
        IF --> RS["Risk score + tier<br/>per customer"]
    end

    subgraph T3["③ RAG Explainability Layer"]
        PDF["AML reference PDFs<br/>(static/)"] --> VI["Vector index<br/>449 page-level chunks"]
        SH["TreeSHAP<br/>top-5 drivers"] --> RET["Vector search<br/>per driver feature"]
        VI --> RET
        RET --> PR["Risk-tier-adapted<br/>prompt"]
        PR --> LLM["Gemini 2.5 Flash-Lite<br/>(Vertex AI Batch)"]
        LLM --> EX["≤2,000-char explanation<br/>cited by document + page"]
    end

    IF --> SH
    RS --> PR
```

| Part | What it does | Where |
|---|---|---|
| **① Knowledge Library** | An interactive reference that turns AML regulation and literature into structured knowledge. Each indicator has a detection rule, a threshold, the model feature that measures it, and its citations. | [`knowledge_library/`](knowledge_library/) |
| **② Bad Actor Detection** | Feature engineering over seven payment channels plus KYC, then separate Isolation Forests for individuals and small businesses. Outputs a 0–1 risk score and a four-level risk tier. | [`bad_actor_detection.ipynb`](bad_actor_detection.ipynb) |
| **③ RAG Explainability** | For each customer: SHAP → vector search over the AML reference PDFs → grounded prompt → Gemini. Run as a batch job over all 61,410 customers. | [`rag_explainability.ipynb`](rag_explainability.ipynb) |

---

## ① AML Knowledge Library

The model's features only mean something to an investigator once they're tied to a recognised red flag. The library makes those links explicit and traceable:

```
model feature            indicator                                       typology                         sources
─────────────            ─────────                                       ────────                         ───────
channel_concentration →  IND-01 Extreme single-channel concentration  →  TYP-01 Pass-Through / Shell  →  FINTRAC-ML, FATF-WIRE
disc_time             →  IND-08 High temporal discontinuity           →  TYP-03 Burst / Layering     →  TFFEAT2023
ttl_volume_to_income  →  IND-12 Volume inconsistent with occupation   →  TYP-04 Income Mismatch      →  FINTRAC-ML
```

- **7 typologies**, each with its laundering stage (placement / layering / integration), severity, and the customer types it applies to
- **17 indicators**, each with an explicit detection rule and threshold (e.g. *HHI `channel_concentration` ≥ 0.75 flag, ≥ 0.90 critical*)
- **15 sources**: FINTRAC guidance, FATF risk-based-approach and wire guidance, FinCEN SAR / structuring advisories, the PCMLTFA, and four peer-reviewed papers
- Separate user guides for modelling experts, AML investigators, and compliance/audit

Investigators can start from a typology and drill down to its red flags and regulatory basis. Modellers can trace any engineered feature to the indicator it operationalises. See [`knowledge_library/README.md`](knowledge_library/README.md) to run it.

---

## ② Bad Actor Detection

**Data:** synthetic Scotiabank customers (53,099 individuals and 8,311 small businesses) with ~5.9M transactions across **card, EFT, EMT, cheque, ABM, wire, and Western Union** over a 91-day window (Nov 2024 – Jan 2025). Labels exist for only ~1,000 customers, and 10 of those are positive, so the problem is unsupervised by necessity.

### Feature engineering (100+ features)

| Family | Examples | AML hypothesis |
|---|---|---|
| **Per-channel statistics** | `card_std`, `wire_count`, `cheque_sum`, `card_mean_to_max_ratio` | Bad actors sit at statistical extremes of how they use each rail |
| **Volume profile** | `max_to_avg_ratio`, `avg_trans_volume`, consistency score | Burst or outlier transactions against an otherwise quiet baseline |
| **Channel concentration** | `channel_concentration` (HHI), `amount_concentration`, `eft_preference` | Shell entities funnel everything through one rail. Smurfs spread evenly across all of them |
| **7-day churn** | `churn_ratio`, `churn_symmetry_count`, `churn_anomaly_count` (local z-score > 3) | Outbound ≈ inbound marks a pass-through account |
| **KYC-adjusted ratios** | `ttl_volume_to_income`, `trans_count_to_sales`, `outbound_to_income_ratio` | Flags activity that a customer's declared income or sales can't explain (occupation/industry-median imputation when missing) |
| **Time–frequency (STFT)** | `tf_kurt`, `tf_entropy`, `disc_time`, `disc_tf`, `sparsity_tf` | Laundering has a different *rhythm*: dormant-then-burst, or scripted periodic transfers |
| **Activity** | `account_age`, `activity_density`, `velocity_variance_7day` | Sleeper accounts, bots, and new accounts moving outsized volume |

The time–frequency features treat each customer's daily net cash flow as a signal. A vectorised short-time Fourier transform (30-day window) runs across all 61k customers at once, and energy, entropy, kurtosis, and discontinuity statistics come out of the resulting spectrogram:

<p align="center">
  <img src="docs/images/stft_non_suspicious.png" width="420" alt="STFT spectrogram of a non-suspicious customer">
  <img src="docs/images/stft_suspicious.png" width="420" alt="STFT spectrogram of a suspicious customer showing a single concentrated burst">
  <br><sub>Left: a non-suspicious customer. Right: a labelled suspicious customer, dormant and then a single concentrated burst of activity.</sub>
</p>

### Feature selection

An Isolation Forest picks split features at random, so feeding it 100+ features dilutes the signal (the "swamping" effect). Selection runs in two stages:

1. **Correlation pruning:** drop one feature from every pair with |ρ| ≥ 0.8. This leaves 77 features.
2. **Supervised filter:** fit XGBoost on the small labelled subset and take the union of the top features by gain and by mean |SHAP|. This gives **24 features for individuals** and **21 for businesses**.

### Model and scoring

- Separate **Isolation Forests** for individuals and small businesses, since their behaviour and KYC fields differ.
- Hyperparameters come from a 36-config grid search on the labelled subset, ranked by PR-AUC.
  - Individuals: `n_estimators=300, max_samples=0.5`
  - Business: `n_estimators=100, max_features=0.5`
- Raw anomaly scores are inverted and min-max scaled to a **0–1 risk score**, then bucketed into tiers by percentile:

| Tier | Population | Downstream use |
|---|---|---|
| **Extremely High** | top 1% | Full explanation: features, indicators, typologies, citations |
| **High** | 1–5% | Full explanation |
| **Medium** | 5–20% | Balanced explanation |
| **Low** | bottom 80% | Brief note on why activity looks normal |

### Results

Evaluated on the labelled subset. With only 6 positive individuals and 4 positive businesses, treat these as directional:

| Segment | ROC-AUC | Avg. precision | Precision @ K |
|---|---|---|---|
| Individuals (912 labelled, 6 positive) | **0.907** | 0.180 | P@10 = 0.30 (≈45× the 0.66% base rate). 4 of 6 positives in the top 25 |
| Small business (88 labelled, 4 positive) | **0.848** | 0.180 | All 4 positives in the top 20 |

<p align="center">
  <img src="docs/images/shap_top5pct_individual.png" width="440" alt="Mean absolute SHAP values for the extremely-high-risk individual accounts">
  <img src="docs/images/ablation_individual.png" width="440" alt="Leave-one-feature-out ablation showing percent change in the top 5% alerts">
  <br><sub>Left: SHAP drivers for Extremely-High-risk individuals. Right: leave-one-feature-out ablation (how much the top-5% alert set changes when each feature is removed).</sub>
</p>

The notebook also covers per-customer **SHAP waterfall** and **LIME** explanations, UMAP projections for both segments, and a feature ablation study.

---

## ③ RAG Explainability Layer

`explain_risk(customer_id)` takes a customer ID and returns a cited justification of that customer's risk score:

1. **Attribution:** TreeSHAP on the customer's Isolation Forest gives the **top-5 features** by |SHAP|. A negative SHAP value pushes the customer toward *anomalous*.
2. **Knowledge base:** every PDF in [`static/`](static/) is extracted page by page with pdfplumber and split into ~1,000-character overlapping chunks that never cross a page boundary, so each excerpt has an exact page to cite. The chunks are embedded locally with [`BAAI/bge-small-en-v1.5`](https://huggingface.co/BAAI/bge-small-en-v1.5) and held in an in-memory cosine-similarity index: 449 chunks from 124 pages.

   | Document | Chunks |
   |---|---|
   | FINTRAC: ML/TF indicators for financial entities | 51 |
   | FFIEC BSA/AML Manual: money laundering and terrorist financing red flags | 31 |
   | FIA red flag indicators by sector | 19 |
   | Basel Committee (BIS): sound management of ML/TF risks | 282 |
   | Feature engineering for transaction anomalies | 66 |

3. **Retrieval:** each of the customer's top SHAP features becomes a query built from its description and AML rationale in [`feature_description.xlsx`](feature_description.xlsx). The hits are merged, de-duplicated and ranked, with at most 2 excerpts per document so several sources stay in play. The model has only 45 distinct features, so per-feature results are cached and the 61k-customer batch adds almost no retrieval cost. Adding a PDF to `static/` extends the knowledge base.
4. **Prompt construction:** tier-specific instructions, the SHAP signals with their feature descriptions and AML rationale, and the retrieved excerpts, each labelled with its document and page. Higher-risk tiers get more excerpts (2 / 3 / 5 / 6 for Low / Medium / High / Extremely High). The model must cite every finding as *(Document, p. N)* and may only cite excerpts it was given.
5. **Generation:** Gemini Flash-Lite via Vertex AI at `temperature=0.2` and 600 max tokens, with a hard 2,000-character cap that truncates at a sentence boundary.
6. **Batching:** prompts for all customers are built locally (SHAP is the CPU-bound step), written as JSONL, and submitted as two **Vertex AI Batch Prediction** jobs (8,311 business and 53,099 individual). The results are parsed back into CSVs.

**Example retrieval** (business customer `SYNID0200821735`, risk score 0.72, *Extremely High*):

```
Top SHAP drivers: ttl_volume_to_sales, total_outbound_amount, disc_time, trans_count_to_sales, velocity_variance_7day

score  excerpt                                                                    retrieved for
0.752  Feature Engineering for TransactionAnomalies, p. 7                         trans_count_to_sales, velocity_variance_7day
0.750  Feature Engineering for TransactionAnomalies, p. 8                         trans_count_to_sales, velocity_variance_7day
0.694  Sound management of risks related to money laundering … terrorism, p. 13   ttl_volume_to_sales
0.689  FIA Red Flag Indicators, p. 6                                              total_outbound_amount
0.687  FINTRACT ML Indicators, p. 10                                              total_outbound_amount
0.686  FINTRACT ML Indicators, p. 6                                               total_outbound_amount
```

The explanations in [`model_outputs/`](model_outputs/) are from the competition-submission run. Re-run the batch section of the notebook to regenerate them with this retrieval layer.

---

## Repository layout

```
.
├── bad_actor_detection.ipynb      ② feature engineering, selection, Isolation Forests, SHAP/LIME/UMAP, ablation
├── rag_explainability.ipynb       ③ SHAP → retrieval → prompt → Gemini, single-customer and batch
├── knowledge_library/             ① React GUI: typologies, indicators, feature map, sources
├── static/                        AML reference PDFs: the RAG layer's vector-search corpus
├── feature_description.xlsx       description and AML rationale for each engineered feature (retrieval queries + prompts)
├── selected_features/             per-customer model inputs (24 individual / 21 business features)
├── models_joblib/                 trained Isolation Forests
├── model_outputs/
│   ├── model_output_individual_accounts_new.csv   risk_score, predicted_label, risk_level
│   ├── model_output_business_accounts_new.csv
│   ├── individual_explanations.csv.gz             generated explanations (gzipped, ~56 MB raw)
│   └── business_explanations.csv
├── docs/images/                   figures used in this README
├── archive/                       earlier iterations, kept for reference (see below)
└── requirements.txt
```

<details>
<summary><b>archive/</b>: how the project evolved</summary>

| Notebook | What it was |
|---|---|
| `01_data_exploration.ipynb` | First look at the data. It found that counterparties aren't identified, which ruled out a graph-based approach |
| `02_anomaly_model_v1_isoforest_autoencoder.ipynb` | First feature set (churn, RCR, STFT) with an Isolation Forest vs. autoencoder comparison |
| `03_isolation_forest_v1.ipynb` | Standalone Isolation Forest pipeline |
| `04_hyperparameter_tuning.ipynb` | Isolation Forest / XGBoost tuning study that fed the final configs |
| `05_explanation_layer_v1.ipynb` | First explanation layer: SHAP + Gemini over PDF guidance, later connected to the Knowledge Library |
| `feature_indicator_map.json` | v1 export of the feature → indicator mapping |

The full development history, including teammates' original branches, is preserved in git.
</details>

---

## Reproducing

```bash
python3.11 -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
```

**Detection (②).** Put the competition CSVs in `data/`: `abm`, `card`, `cheque`, `eft`, `emt`, `wire`, `westernunion`, `kyc_individual`, `kyc_smallbusiness`, and `labels`. That folder is git-ignored because the data isn't redistributable. Then run `bad_actor_detection.ipynb`.

**Explainability (③).** SHAP, the vector index, retrieval and prompt building all run locally. The first run downloads the ~130 MB embedding model from Hugging Face. Only generation needs a GCP project with Vertex AI enabled:

1. Authenticate: `gcloud auth application-default login`
2. In `rag_explainability.ipynb`, set `PROJECT_ID`, `LOCATION`, `GCS_BUCKET` and `GCS_PREFIX`.
3. Run `explain_risk(...)` for single customers, or the batch section for everyone.

The RAG notebook only needs what's committed (`static/`, `selected_features/`, `models_joblib/`, `model_outputs/`, `feature_description.xlsx`), not the raw data.

**Knowledge Library (①).** `cd knowledge_library && npm ci && npm start`, then open http://localhost:3000.

---

## Team 23

| Contributor (GitHub) | Main areas |
|---|---|
| annydx | Feature engineering, detection model, ablation study, first SHAP explanation layer |
| kaddou16 | AML Knowledge Library |
| KojoAning | Isolation Forest pipeline and hyperparameter tuning |
| alimxhamed4813 | RAG explainability pipeline, Gemini batch inference, repository |

<sub>Built with scikit-learn, XGBoost, SHAP, LIME, UMAP, SciPy, sentence-transformers, pdfplumber, React, and Google Vertex AI (Gemini). The data is synthetic and provided by Scotiabank for the competition.</sub>
