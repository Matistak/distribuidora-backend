// Archivo de inicio para Node.js en cPanel (Passenger). Carga el backend ESM.
import("./dist/server.js").catch((err) => {
  console.error(err);
  process.exit(1);
});
