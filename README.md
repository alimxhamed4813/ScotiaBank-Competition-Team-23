# Team 23: Explainable AML Detection

**Scotiabank Anti-Money Laundering ML Competition**

An end-to-end anti-money-laundering system. It scores **61,410 bank customers** for money-laundering risk with unsupervised anomaly detection, then writes a **cited, regulator-grounded explanation** for every customer. Each explanation is produced by a retrieval-augmented LLM over a hand-built AML knowledge base.

> Anomaly detectors are good at saying *who* looks unusual and bad at saying *why* in terms a compliance analyst can act on. This project closes that gap. Every risk score comes with the SHAP features behind it, the FINTRAC/FATF red-flag indicators those features map to, the laundering typology they suggest, and the sources that back each claim.

<p align="center">
  <img src="docs/images/umap_individual.png" width="720" alt="UMAP projection of individual customers coloured by risk tier: Extremely High and High risk customers form a separate cluster">
  <br><sub>UMAP of the 24-feature space for 53k individual customers. The model's Extremely High / High tiers separate into a distinct behavioural cluster.</sub>
</p>

---

## System overview

The system has three parts that feed each other:

```mermaid
flowchart LR
    subgraph T1["① AML Knowledge Library (React)"]
        KB["7 typologies · 17 indicators<br/>22 feature mappings · 15 sources"]
    end

    subgraph T2["② Bad Actor Detection"]
        RAW["7 transaction channels<br/>+ KYC (≈5.9M txns)"] --> FE["100+ engineered features<br/>(statistical, flow, KYC-ratio, STFT)"]
        FE --> SEL["Correlation pruning →<br/>XGBoost + SHAP selection"]
        SEL --> IF["Isolation Forests<br/>individual · business"]
        IF --> RS["Risk score + tier<br/>per customer"]
    end

    subgraph T3["③ RAG Explainability Layer"]
        SH["TreeSHAP<br/>top-5 drivers"] --> RET["Retrieve indicators,<br/>typologies, source text"]
        RET --> PR["Risk-tier-adapted<br/>prompt"]
        PR --> LLM["Gemini 2.5 Flash-Lite<br/>(Vertex AI Batch)"]
        LLM --> EX["≤2,000-char cited<br/>explanation"]
    end

    IF --> SH
    RS --> PR
    KB -- "feature → indicator / typology index" --> RET
```

| Part | What it does | Where |
|---|---|---|
| **① Knowledge Library** | Turns AML regulation and literature into structured, machine-readable knowledge. Each indicator has a detection rule, a threshold, the model feature that measures it, and its citations. | [`knowledge_library/`](knowledge_library/) |
| **② Bad Actor Detection** | Feature engineering over seven payment channels plus KYC, then separate Isolation Forests for individuals and small businesses. Outputs a 0–1 risk score and a four-level risk tier. | [`bad_actor_detection.ipynb`](bad_actor_detection.ipynb) |
| **③ RAG Explainability** | For each customer: SHAP → retrieval from the Knowledge Library → grounded prompt → Gemini. Run as a batch job over all 61,410 customers. | [`rag_explainability.ipynb`](rag_explainability.ipynb) |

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

The library is also the RAG layer's retrieval corpus. Every claim in a generated explanation traces back to an indicator ID, a typology ID, and a source ID in this app. See [`knowledge_library/README.md`](knowledge_library/README.md) to run it.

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
2. **Retrieval:** the knowledge base is parsed from the Knowledge Library's production JS bundle into two indexes, `feature → indicators` and `feature → typologies`. Results are filtered by customer type (individual or business). The cited sources are fetched, cleaned with BeautifulSoup, and cached in [`source_cache/`](source_cache/).
3. **Prompt construction:** tier-specific instructions plus a context block that holds the feature descriptions and AML rationale from [`feature_description.xlsx`](feature_description.xlsx), the triggered indicators with their rules and thresholds, the candidate typologies, and source excerpts. The source budget scales with risk (500 / 1,000 / 1,500 chars per source), so high-risk cases get the deepest grounding.
4. **Generation:** Gemini Flash-Lite via Vertex AI at `temperature=0.2` and 600 max tokens, with a hard 2,000-character cap that truncates at a sentence boundary.
5. **Batching:** prompts for all customers are built locally (SHAP is the CPU-bound step), written as JSONL, and submitted as two **Vertex AI Batch Prediction** jobs (8,311 business and 53,099 individual). The results are parsed back into CSVs.

**Example output** (business customer, risk score 0.72, *Extremely High*):

> Customer SYNID0200821735 has been flagged by the Isolation Forest model with a risk score of 0.7207, indicating a high probability of illicit financial activity.
>
> **Key Feature Drivers (SHAP Analysis):** The anomaly is primarily driven by `ttl_volume_to_sales` (-5.9237) and `trans_count_to_sales` (-5.5761), indicating that transaction volumes and frequencies are mathematically inconsistent with the customer's stated financial capacity. […] `disc_time` (-3.6113) and `activity_density` (-0.9335) highlight abrupt, non-rhythmic behavioral shifts characteristic of scripted layering or account takeover (TFFEAT2023, UNSUP2022).
>
> **Triggered AML Indicators:**
> - **[IND-10] Minimal economic retention:** The account exhibits near-zero net flow, where total inbound volume is immediately offset by outbound transfers. This lack of net accumulation is a hallmark of conduit accounts used by organized crime (FINTRAC-OCG, FATF-OCG).
> - **[IND-08] High temporal discontinuity:** […]
>
> **Money Laundering Typologies:**
> - **[TYP-05] Business Revenue Mismatch:** The transaction flows significantly exceed expected industry revenue, suggesting the entity is a front for co-mingling illicit proceeds (FINTRAC-OCG, FATF-RBA, SCORE2021). […]

All 61,410 generated explanations are in [`model_outputs/`](model_outputs/).

---

## Repository layout

```
.
├── bad_actor_detection.ipynb      ② feature engineering, selection, Isolation Forests, SHAP/LIME/UMAP, ablation
├── rag_explainability.ipynb       ③ SHAP → retrieval → prompt → Gemini, single-customer and batch
├── knowledge_library/             ① React app: typologies, indicators, feature map, sources
├── feature_description.xlsx       description and AML rationale for each engineered feature (used in prompts)
├── selected_features/             per-customer model inputs (24 individual / 21 business features)
├── models_joblib/                 trained Isolation Forests (see Known issues)
├── model_outputs/
│   ├── model_output_individual_accounts_new.csv   risk_score, predicted_label, risk_level
│   ├── model_output_business_accounts_new.csv
│   ├── individual_explanations.csv.gz             generated explanations (gzipped, ~56 MB raw)
│   └── business_explanations.csv
├── source_cache/                  cleaned text of the regulatory sources retrieved by the RAG layer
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

**Explainability (③).** Needs Node.js (to parse the knowledge-base bundle) and a GCP project with Vertex AI enabled.

1. Serve a production build of the Knowledge Library: `cd knowledge_library && npm ci && npm run build && npx serve -s build -l 3000`
2. Authenticate: `gcloud auth application-default login`
3. In `rag_explainability.ipynb`, set `PROJECT_ID`, `LOCATION`, `GCS_BUCKET`, and `GCS_PREFIX`, and point `extract_knowledge_base_from_app` at `http://localhost:3000/`.
4. Run `explain_risk(...)` for single customers, or the batch section for everyone.

The RAG notebook only needs what's committed (`selected_features/`, `models_joblib/`, `model_outputs/`, `feature_description.xlsx`), not the raw data.

---

## Known issues

- **The business model file is a copy of the individual model.** The last cell of `bad_actor_detection.ipynb` dumps `iso_forest` (the individual model) to both filenames, so `models_joblib/iso_forest_business.joblib` is byte-identical to the individual one. The *risk scores* in `model_outputs/` are correct because they were computed in-notebook. The **SHAP values behind the business explanations** came from the wrong model, though. Fix: dump `iso_forest_bus`, then regenerate business explanations.
- **The deployed Knowledge Library is offline.** The notebook's default `https://team23finalaml.netlify.app/` no longer resolves, so serve a local build as described above.
- **Some explanations are empty** (18 business and 182 individual) where the batch job returned no text. Re-running those IDs through `explain_risk` fills them in.
- **Evaluation is thin.** Only 10 positive labels exist, so the metrics above are directional rather than statistically robust. Hyperparameters and feature selection were tuned on the same labelled subset.

---

## Team 23

| Contributor (GitHub) | Main areas |
|---|---|
| annydx | Feature engineering, detection model, ablation study, first SHAP explanation layer |
| kaddou16 | AML Knowledge Library and its link into the RAG pipeline |
| KojoAning | Isolation Forest pipeline and hyperparameter tuning |
| alimxhamed4813 | RAG explainability pipeline, Gemini batch inference, repository |

<sub>Built with scikit-learn, XGBoost, SHAP, LIME, UMAP, SciPy, React, and Google Vertex AI (Gemini). The data is synthetic and provided by Scotiabank for the competition.</sub>
