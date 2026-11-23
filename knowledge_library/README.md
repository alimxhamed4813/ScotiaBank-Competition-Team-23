# AML Knowledge Library

Part 1 of the Team 23 AML system: a single-page React app that catalogs the domain knowledge behind the detection model. The RAG explainability layer also uses it as its **retrieval corpus**.

| Tab | Contents |
|---|---|
| **Typologies** | 7 money-laundering typologies (e.g. *Pass-Through / Shell Entity*, *Structuring*), each with its ML stage, severity, customer types, indicators, model features and sources |
| **Indicators** | 17 red-flag indicators (`IND-01` … `IND-17`), each with a detection rule, threshold, the model feature that operationalises it, and citations |
| **Feature Map** | 22 engineered model features traced to the indicators they measure |
| **Sources** | 15 regulatory and academic sources (FINTRAC, FATF, FinCEN, PCMLTFA, peer-reviewed papers) |
| **README** | In-app methodology, user manual and design assumptions |

All content lives as plain JS constants (`SOURCES`, `TYPOLOGIES`, `INDICATORS`, `FEATURE_MAP`) at the top of [`src/aml_dashboard.jsx`](src/aml_dashboard.jsx).

## Run it

```bash
npm ci
npm start            # dev server on http://localhost:3000
npm test             # smoke test
npm run build        # production build in build/
```

## Using it as the RAG knowledge base

`rag_explainability.ipynb` builds its knowledge base by fetching the app's HTML, finding the production bundle `static/js/main.<hash>.js`, and parsing the data constants out of it with Node. The bundle has to be a **production build**, because the dev server's `bundle.js` doesn't match the notebook's regex. To serve one locally:

```bash
npm run build && npx serve -s build -l 3000
```

Then call `extract_knowledge_base_from_app(url="http://localhost:3000/")` in the notebook. Its default URL, `https://team23finalaml.netlify.app/`, was the competition deployment and is no longer online.
