/**
 * Application root. Routing, services wiring and the room zones (Limen, Spatium, Instrumenta, Tabularium)
 * arrive with their own tasks; this shell only proves the toolchain end to end.
 */
export function App() {
  return (
    <main aria-labelledby="aedes-title">
      <h1 id="aedes-title">Aedes</h1>
    </main>
  );
}
