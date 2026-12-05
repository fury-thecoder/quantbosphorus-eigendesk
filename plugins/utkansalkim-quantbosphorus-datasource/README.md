# QuantBosphorus Streaming Engine (Grafana Data Source Plugin)

**Developed by Utkan Salkım (2024502090) — Boğaziçi University MIS 233.01**

Hybrid live WebSocket + deterministic quantitative simulation data source powering **QuantBosphorus / EigenDesk**:
- Streams live **Binance L2 Order Books, Aggressor Trades & Multi-Asset Tickers** (`wss://data-stream.binance.vision`).
- Fetches live **Deribit BTC/ETH Options Chains** (`wss://www.deribit.com/ws/api/v2`) for 3D Implied Volatility surfaces.
- Seamless **Zero-Fragility Fallback** to a coupled Heston/Hawkes/Nelson-Siegel simulator including the **Bosphorus & Global Macro** universe (`BIST100, USDTRY, SPX, NDX, GOLD, US10Y`).

