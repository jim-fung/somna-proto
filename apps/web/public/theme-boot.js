/*
 * Somna · first-frame palette.
 *
 * Mirrors resolveTheme() in packages/ui/src/Theme.ts so the page never paints
 * a bright surface at 03:12. Keep the two in step.
 */
(function () {
  try {
    var prefs = {};
    try {
      prefs = JSON.parse(localStorage.getItem("somna.prefs.v1") || "{}") || {};
    } catch (e) {}
    var theme = prefs.theme;
    if (theme !== "midnight" && theme !== "daylight" && theme !== "indigo") theme = "auto";
    if (theme === "auto") {
      var sleep = prefs.sleep || { start: "23:00", end: "07:00" };
      var d = new Date();
      var minutes = d.getHours() * 60 + d.getMinutes();
      var toMin = function (s) {
        var p = String(s).split(":");
        return (parseInt(p[0], 10) || 0) * 60 + (parseInt(p[1], 10) || 0);
      };
      var a = toMin(sleep.start);
      var b = toMin(sleep.end);
      var inSleep = a !== b && (a > b ? minutes >= a || minutes < b : minutes >= a && minutes < b);
      var dark = !!(window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches);
      theme = inSleep ? "midnight" : dark ? "indigo" : "daylight";
    }
    document.documentElement.setAttribute("data-theme", theme);
  } catch (e) {}
})();
