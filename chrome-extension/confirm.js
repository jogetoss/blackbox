// A button that acts on a second click within 4 s: the first click asks "<label>? Click again"
function confirmClick(btn, action) {
  const label = btn.textContent;
  let armed = null;
  btn.onclick = () => {
    if (armed) {
      clearTimeout(armed);
      armed = null;
      btn.textContent = label;
      action();
      return;
    }
    btn.textContent = `${label}? Click again`;
    armed = setTimeout(() => {
      armed = null;
      btn.textContent = label;
    }, 4000);
  };
}
