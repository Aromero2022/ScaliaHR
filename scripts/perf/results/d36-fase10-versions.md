Revisión de versiones (2026-12-03, registro de npm):
- next: latest 16.5.0; backport 15.5.29 (2026-11-03) es la última de 15.x; la del proyecto, 15.5.28 (2026-10-14).
- 15.5.28 → 15.5.29: los runtimes app-page*.runtime.* (donde está Flight del App Router) y react-server-dom-webpack-server.node.production.js son idénticos byte a byte; solo cambian pages*, pages-api* y server.runtime.prod.js. 15.5.29 no corrige la retención.
- 16.5.0 (major): app-page.runtime.prod.js conserva el mismo código: `0===e.pendingChunks&&(12>e.status&&e.cacheController.abort(Error("This render completed successfully. All cacheSignals are now aborted…")))`. Tampoco la corrige (y sería un salto de major).
- react: latest 19.3.1; Next vendoriza su propio React (compiled), así que actualizar react/react-dom del proyecto no cambia el Flight server que corre el App Router.
Conclusión: no hay versión estable de Next 15 (ni la 16.5.0) que corrija la retención; el parche de D60 sigue siendo necesario. No se mide la actualización.

Revisión del 2026-12-04 (registro de npm, misma consulta): sin versiones estables nuevas. next: latest 16.5.0 (2026-12-02), backport 15.5.29 (2026-11-03), la última de 15.x; la estable anterior a 16.5.0 es 16.4.6 (2026-11-09). react: latest 19.3.1 y backport 19.1.10 (las dos del 2026-10-14). Sigue sin haber una versión estable de Next 15 ni de React que corrija la retención de D60; el parche se queda y no se actualiza en este PR.
