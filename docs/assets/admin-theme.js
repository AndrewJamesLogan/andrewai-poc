// Runs before the page paints, so a saved light or dark choice doesn't flash. No choice = follow the device.
try {
  const theme = localStorage.getItem("andrewai.admin.theme");
  if (theme === "light" || theme === "dark") document.documentElement.dataset.theme = theme;
} catch { /* storage blocked: follow the device */ }
