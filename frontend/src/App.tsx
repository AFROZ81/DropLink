import BackendHealthStatus from "./features/backendHealth/BackendHealthStatus";

function App() {
  return (
    <main className="flex min-h-screen items-center justify-center px-5 py-12 sm:px-8">
      <section
        aria-labelledby="page-title"
        className="w-full max-w-2xl rounded-3xl border border-slate-200 bg-white px-6 py-12 text-center shadow-sm sm:px-12 sm:py-16"
      >
        <p className="mb-5 text-sm font-semibold uppercase tracking-[0.2em] text-blue-700">
          Secure cross-device sharing
        </p>
        <h1
          id="page-title"
          className="text-4xl font-bold tracking-tight text-slate-950 sm:text-6xl"
        >
          DropLink
        </h1>
        <p className="mt-4 text-xl font-medium text-slate-700 sm:text-2xl">
          Connect. Share. Done.
        </p>
        <p
          role="status"
          className="mx-auto mt-10 max-w-md rounded-xl bg-blue-50 px-5 py-4 text-sm leading-6 text-blue-950"
        >
          Under active development. Sharing features are not implemented yet.
        </p>
        <BackendHealthStatus />
      </section>
    </main>
  );
}

export default App;
