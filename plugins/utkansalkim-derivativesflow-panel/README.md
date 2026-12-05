# QuantBosphorus Derivatives Flow, GEX & Lead-Lag AI

> **Developed by Utkan Salkım (`2024502090`) • Boğaziçi University MIS 233.01**

An institutional real-time derivatives microstructure & cross-venue price discovery panel plugin for Grafana 11.x combining four streaming quantitative engines:

1. **Univariate & Multivariate Hawkes Process Intensity & Cascade Classifier**: Incrementally updates the exponentially decaying arrival kernel $\lambda(t)$ on every incoming trade timestamp and pairs its spectral branching ratio $\rho(N)$ with the Online Isolation Forest detector to classify price spikes as **Organic Liquidity Waves** vs **Algorithmic Cascades**.
2. **Real-Time Liquidation & Funding Rate Stop-Hunt Heatmap**: Correlates Binance Futures open interest, funding imbalances, and `forceOrder` liquidations with Spot Bid/Ask liquidity walls into a 2D `Float32Array` matrix rendered on high-DPI Canvas with live stop-hunt sweep markers.
3. **Deribit Gamma Exposure (GEX) & Zero-Gamma Flip Calculator**: Computes net Market Maker Gamma per strike across the Deribit options chain (supporting both `SHORT_CALLS_LONG_PUTS` and `TRADE_DIRECTION_INFERENCE` models), identifying the **Zero-Gamma Flip Level**, **Call/Put Walls**, **Positive-GEX Pinning Zones**, and **Negative-GEX Gamma Squeeze Triggers**.
4. **Cross-Exchange Hayashi-Yoshida Lead-Lag Matrix (`-100ms` to `+100ms`)**: Aligns tick-by-tick Binance Spot, Binance Futures, and Deribit feeds via Exchange Event Timestamp `E` ring buffers to identify the price-discovery leader and exact millisecond follower lags.

