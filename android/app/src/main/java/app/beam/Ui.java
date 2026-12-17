package app.beam;

import android.app.AlertDialog;
import android.content.Context;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.text.TextUtils;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;

/** Small helpers for building the screens in code. */
final class Ui {
  // The same palette as the web and desktop apps.
  static final int BG = 0xFF0F1626, CARD = 0xFF172136, LINE = 0xFF2A3752, TEXT = 0xFFEDF2FA, DIM = 0xFF93A1B8,
      ACCENT = 0xFF2F6BFF, ACCENT2 = 0xFF5CC8FF, GOOD = 0xFF4ADE9A, BAD = 0xFFFF7B7B;

  static int dp(Context c, float v) {
    return Math.round(TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v, c.getResources().getDisplayMetrics()));
  }

  static TextView text(Context c, String s, float sp, int color, boolean bold) {
    TextView t = new TextView(c);
    t.setText(s);
    t.setTextSize(sp);
    t.setTextColor(color);
    if (bold) t.setTypeface(Typeface.DEFAULT_BOLD);
    return t;
  }

  static TextView oneLine(TextView t) {
    t.setSingleLine(true);
    t.setEllipsize(TextUtils.TruncateAt.END);
    return t;
  }

  /** Beam's switch, the same as on the web: a roomy pill (dark when off, Beam's blue gradient when on)
   *  with a white knob that has a soft shadow. */
  static void styleSwitch(android.widget.Switch s) {
    Context c = s.getContext();
    int h = dp(c, 28), w = dp(c, 48), knob = dp(c, 22), pad = dp(c, 3);
    // Knob: a white circle, inset so it sits inside the track.
    GradientDrawable k = new GradientDrawable();
    k.setShape(GradientDrawable.OVAL);
    k.setColor(0xFFFFFFFF);
    k.setSize(knob, knob);
    k.setStroke(dp(c, 0.5f), 0x33000000);
    android.graphics.drawable.InsetDrawable thumb = new android.graphics.drawable.InsetDrawable(k, pad);
    // Track: off and on.
    GradientDrawable off = new GradientDrawable();
    off.setCornerRadius(h / 2f);
    off.setColor(0xFF26314A);
    off.setStroke(dp(c, 1), 0x12FFFFFF);
    off.setSize(w, h);
    GradientDrawable on = new GradientDrawable(GradientDrawable.Orientation.TL_BR, new int[] { ACCENT, ACCENT2 });
    on.setCornerRadius(h / 2f);
    on.setSize(w, h);
    android.graphics.drawable.StateListDrawable track = new android.graphics.drawable.StateListDrawable();
    track.addState(new int[] { android.R.attr.state_checked }, on);
    track.addState(new int[] {}, off);
    track.setEnterFadeDuration(180);
    track.setExitFadeDuration(180);
    s.setThumbDrawable(thumb);
    s.setTrackDrawable(track);
    s.setThumbTintList(null);
    s.setTrackTintList(null);
    s.setSwitchMinWidth(w);
    s.setShowText(false);
    s.setBackground(null);
    s.setElevation(0);
    s.setSwitchPadding(dp(c, 12));
  }

  /** The ">" at the end of a row that opens a page. */
  static View chevron(Context c) {
    android.widget.ImageView iv = new android.widget.ImageView(c);
    iv.setImageResource(c.getResources().getIdentifier("ic_chev", "drawable", c.getPackageName()));
    iv.setImageTintList(android.content.res.ColorStateList.valueOf(DIM));
    iv.setLayoutParams(new LinearLayout.LayoutParams(dp(c, 18), dp(c, 18)));
    return iv;
  }

  /** A row icon: Beam's line drawing, centered in a softly tinted rounded tile. */
  static View iconTile(Context c, String key, boolean danger) {
    android.widget.FrameLayout tile = new android.widget.FrameLayout(c);
    tile.setBackground(round(danger ? 0x1AFF7B7B : 0x1A5CC8FF, dp(c, 10)));
    android.widget.ImageView iv = new android.widget.ImageView(c);
    int res = c.getResources().getIdentifier("ic_" + key, "drawable", c.getPackageName());
    if (res != 0) iv.setImageResource(res);
    iv.setImageTintList(android.content.res.ColorStateList.valueOf(danger ? BAD : ACCENT2));
    iv.setScaleType(android.widget.ImageView.ScaleType.FIT_CENTER);
    android.widget.FrameLayout.LayoutParams lp = new android.widget.FrameLayout.LayoutParams(dp(c, 20), dp(c, 20), Gravity.CENTER);
    tile.addView(iv, lp);
    return tile;
  }

  static GradientDrawable round(int color, float radiusPx) {
    GradientDrawable g = new GradientDrawable();
    g.setColor(color);
    g.setCornerRadius(radiusPx);
    return g;
  }

  static Button button(Context c, String label, int bg, int fg, View.OnClickListener l) {
    Button b = new Button(c);
    b.setText(label);
    b.setAllCaps(false);
    b.setTextColor(fg);
    b.setTextSize(14);
    b.setTypeface(Typeface.DEFAULT_BOLD);
    b.setBackground(round(bg, dp(c, 10)));
    b.setMinHeight(0);
    b.setMinimumHeight(0);
    b.setMinWidth(0);
    b.setMinimumWidth(0);
    int h = dp(c, 14), v = dp(c, 8);
    b.setPadding(h, v, h, v);
    b.setStateListAnimator(null);
    b.setOnClickListener(l);
    return b;
  }

  static LinearLayout row(Context c) {
    LinearLayout l = new LinearLayout(c);
    l.setOrientation(LinearLayout.HORIZONTAL);
    l.setGravity(Gravity.CENTER_VERTICAL);
    return l;
  }

  static LinearLayout col(Context c) {
    LinearLayout l = new LinearLayout(c);
    l.setOrientation(LinearLayout.VERTICAL);
    return l;
  }

  static LinearLayout.LayoutParams lp(int w, int h) { return new LinearLayout.LayoutParams(w, h); }

  static LinearLayout.LayoutParams margins(Context c, int w, int h, float l, float t, float r, float b) {
    LinearLayout.LayoutParams p = new LinearLayout.LayoutParams(w, h);
    p.setMargins(dp(c, l), dp(c, t), dp(c, r), dp(c, b));
    return p;
  }

  /** A small gold star on a device's circle: it's pinned to the top. */
  static void addStar(Context c, LinearLayout bubble) {
    if (bubble.getChildCount() == 0) return;
    View circle = bubble.getChildAt(0);
    bubble.removeViewAt(0);
    android.widget.FrameLayout f = new android.widget.FrameLayout(c);
    f.setClipChildren(false);
    f.addView(circle, circle.getLayoutParams() != null ? new android.widget.FrameLayout.LayoutParams(circle.getLayoutParams().width, circle.getLayoutParams().height) : new android.widget.FrameLayout.LayoutParams(-2, -2));
    TextView star = text(c, "★", 11, 0xFF3A2A00, true);
    star.setGravity(Gravity.CENTER);
    android.graphics.drawable.GradientDrawable g = new android.graphics.drawable.GradientDrawable();
    g.setShape(android.graphics.drawable.GradientDrawable.OVAL);
    g.setColor(0xFFFFD166);
    g.setStroke(dp(c, 2), BG);
    star.setBackground(g);
    android.widget.FrameLayout.LayoutParams lp = new android.widget.FrameLayout.LayoutParams(dp(c, 22), dp(c, 22), Gravity.TOP | Gravity.END);
    lp.setMargins(0, -dp(c, 2), -dp(c, 2), 0);
    f.addView(star, lp);
    bubble.addView(f, 0, circle.getLayoutParams() instanceof LinearLayout.LayoutParams ? circle.getLayoutParams() : new LinearLayout.LayoutParams(-2, -2));
  }

  /** A pop-up title that wraps instead of cutting off (for long device names). */
  static TextView title(Context c, String s) {
    TextView t = text(c, s, 19, TEXT, true);
    t.setPadding(dp(c, 24), dp(c, 20), dp(c, 24), dp(c, 6));
    t.setBreakStrategy(android.text.Layout.BREAK_STRATEGY_HIGH_QUALITY);
    return t;
  }

  static AlertDialog.Builder dialog(Context c) {
    return new AlertDialog.Builder(c, R.style.BeamDialog);
  }

  static String emoji(String kind) {
    if (kind == null) return "🌐";
    switch (kind) {
      case "android": case "iphone": return "📱";
      case "mac": case "chromebook": return "💻";
      case "windows": return "🖥️";
      case "ipad": return "📲";
      default: return "🌐";
    }
  }

  /** The line icon for a device: by what it is (form) when it says, otherwise by its system (kind). */
  static int deviceIcon(Context c, String kind, String form) {
    if (form != null && java.util.Arrays.asList("phone", "tablet", "laptop", "desktop", "allinone", "mini", "studio", "tower").contains(form))
      return c.getResources().getIdentifier("ic_d_" + form, "drawable", c.getPackageName());
    String k = "web";
    if (kind != null) switch (kind) {
      case "android": case "iphone": k = "phone"; break;
      case "mac": case "chromebook": k = "laptop"; break;
      case "windows": k = "desktop"; break;
      case "ipad": k = "tablet"; break;
    }
    return c.getResources().getIdentifier("ic_d_" + k, "drawable", c.getPackageName());
  }

  /** Lets long names like "NLA_Production_MAC_3" wrap at the underscores instead of mid-word. */
  static String wrapFriendly(String s) {
    return s == null ? "" : s.replace("_", "_\u200B").replace("-", "-\u200B");
  }

  /** One of my devices that's offline: a grey icon, shown in the Offline section (dimmed by the caller). */
  static LinearLayout offlineBubble(Context c, Beam.Peer p) {
    LinearLayout box = peerBubble(c, p, true, null, false);
    android.widget.FrameLayout circle = (android.widget.FrameLayout) box.getChildAt(0);
    ((android.widget.ImageView) circle.getChildAt(0)).setImageTintList(android.content.res.ColorStateList.valueOf(DIM));
    return box;
  }

  static LinearLayout peerBubble(Context c, Beam.Peer p, boolean paired, String note, boolean offline) {
    LinearLayout box = col(c);
    box.setGravity(Gravity.CENTER_HORIZONTAL);
    int pad = dp(c, 6);
    box.setPadding(pad, pad, pad, pad);
    // A quiet round tile with a line icon; a ring appears while something's happening with it.
    android.widget.FrameLayout circle = new android.widget.FrameLayout(c);
    GradientDrawable g = new GradientDrawable();
    g.setShape(GradientDrawable.OVAL);
    g.setColor(CARD);
    g.setStroke(note != null ? dp(c, 2.5f) : dp(c, 1), note != null ? ACCENT2 : LINE);
    circle.setBackground(g);
    android.widget.ImageView icon = new android.widget.ImageView(c);
    int res = deviceIcon(c, p.kind, p.form);
    if (res != 0) icon.setImageResource(res);
    icon.setImageTintList(android.content.res.ColorStateList.valueOf(ACCENT2));
    icon.setScaleType(android.widget.ImageView.ScaleType.FIT_CENTER);
    circle.addView(icon, new android.widget.FrameLayout.LayoutParams(dp(c, 28), dp(c, 28), Gravity.CENTER));
    box.addView(circle, lp(dp(c, 64), dp(c, 64)));
    // Long names wrap onto a second line (at underscores when there are some, up to three lines); press and hold to see the whole thing.
    TextView name = text(c, wrapFriendly(p.name), 13.5f, TEXT, false);
    name.setMaxLines(3); // a long name like NLA_Production_MAC_3 shows whole, over three short lines
    name.setLineSpacing(0, 1.05f);
    name.setEllipsize(android.text.TextUtils.TruncateAt.END);
    name.setGravity(Gravity.CENTER);
    box.addView(name, margins(c, -1, -2, 0, 8, 0, 0)); // as wide as its column
    box.setOnLongClickListener(v -> {
      android.widget.Toast.makeText(c, p.model != null && !p.model.isEmpty() ? p.name + "\n" + p.model : p.name, android.widget.Toast.LENGTH_LONG).show();
      return true;
    });
    // Only say something when it's worth saying: what's happening, or that it's someone else's device.
    // ("My device" under every device was noise: they're all yours unless marked.)
    String label = note != null ? note : !paired ? "Paired" + (offline ? " · offline" : "") : offline ? "Offline mode" : null;
    if (label != null) {
      TextView tag = text(c, label, 11.5f, note != null ? ACCENT2 : DIM, false);
      tag.setGravity(Gravity.CENTER);
      box.addView(tag, margins(c, -2, -2, 0, 2, 0, 0));
    }
    return box;
  }
}
