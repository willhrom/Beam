package app.beam;

import android.animation.ObjectAnimator;
import android.animation.PropertyValuesHolder;
import android.animation.ValueAnimator;
import android.content.Context;
import android.content.res.ColorStateList;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.text.TextUtils;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.animation.DecelerateInterpolator;
import android.view.animation.PathInterpolator;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.TextView;

import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;

/**
 * The "… wants to send you" card, the same design as the web, Mac and Windows apps: the sender's
 * device with a slow ripple, what they're sending in a tile coloured by kind of file, then two big
 * answers. The pieces arrive one after another so the eye reads who → what → answer.
 */
final class IncomingCard {
  private IncomingCard() {}

  // ---------- kinds of file (keep in step with fileKind() in web/app.js) ----------
  static String fileKind(Transfer.Item i) {
    String name = i.name == null ? "" : i.name, type = i.type == null ? "" : i.type;
    if (i.text) return name.trim().matches("(?i)^https?://\\S+$") ? "link" : "text";
    int dot = name.lastIndexOf('.');
    String ext = dot >= 0 ? name.substring(dot + 1).toLowerCase(Locale.ROOT) : "";
    if (type.startsWith("image/") || ext.matches("heic|heif|jpe?g|png|gif|webp|avif|bmp|tiff?|raw|dng|cr2|nef|arw")) return "photo";
    if (type.startsWith("video/") || ext.matches("mp4|mov|m4v|mkv|webm|avi|hevc|3gp")) return "video";
    if (type.startsWith("audio/") || ext.matches("mp3|m4a|wav|flac|aac|ogg|opus|aiff?")) return "audio";
    if (ext.matches("zip|rar|7z|tar|gz|tgz|bz2|xz|dmg|iso|apk|exe|msi|pkg")) return "archive";
    if (type.matches(".*(pdf|word|document|sheet|excel|presentation|powerpoint).*") || type.startsWith("text/")
        || ext.matches("pdf|docx?|xlsx?|pptx?|key|pages|numbers|odt|ods|odp|rtf|txt|md|csv|epub")) return "doc";
    return "file";
  }

  static String topFolder(List<Transfer.Item> items) {
    Set<String> tops = new HashSet<>();
    for (Transfer.Item i : items) {
      if (i.path == null || i.path.isEmpty()) return null;
      tops.add(i.path.split("/")[0]);
    }
    return tops.size() == 1 ? tops.iterator().next() : null;
  }

  static String itemsKind(List<Transfer.Item> items) {
    if (topFolder(items) != null) return "folder";
    Set<String> kinds = new HashSet<>();
    for (Transfer.Item i : items) kinds.add(fileKind(i));
    return kinds.size() == 1 ? kinds.iterator().next() : "many";
  }

  static int kindColor(String k) {
    switch (k) {
      case "photo": case "link": return 0xFF5CC8FF;
      case "video": return 0xFFB69CFF;
      case "audio": return 0xFFFF9F6B;
      case "doc": case "many": return 0xFF8FB0FF;
      case "archive": return 0xFFFFD166;
      case "folder": return 0xFF4ADE9A;
      default: return 0xFFB6C2D6;
    }
  }

  static String kindLabel(String k) {
    switch (k) {
      case "photo": return "Photo";
      case "video": return "Video";
      case "audio": return "Audio";
      case "doc": return "Document";
      case "archive": return "Archive";
      case "folder": return "Folder";
      case "text": return "Text";
      case "link": return "Link";
      case "many": return "Files";
      default: return "File";
    }
  }

  static boolean motion() {
    return ValueAnimator.areAnimatorsEnabled(); // false when "Remove animations" is on
  }

  // ---------- building blocks ----------
  static View glyphTile(Context c, String kind, int sizeDp, int iconDp, float radiusDp) {
    int color = kindColor(kind);
    FrameLayout tile = new FrameLayout(c);
    GradientDrawable bg = Ui.round((color & 0x00FFFFFF) | 0x24000000, Ui.dp(c, radiusDp));
    bg.setStroke(Ui.dp(c, 1), (color & 0x00FFFFFF) | 0x40000000);
    tile.setBackground(bg);
    ImageView iv = new ImageView(c);
    int res = c.getResources().getIdentifier("ic_k_" + kind, "drawable", c.getPackageName());
    if (res != 0) iv.setImageResource(res);
    iv.setImageTintList(ColorStateList.valueOf(color));
    tile.addView(iv, new FrameLayout.LayoutParams(Ui.dp(c, iconDp), Ui.dp(c, iconDp), Gravity.CENTER));
    tile.setLayoutParams(new LinearLayout.LayoutParams(Ui.dp(c, sizeDp), Ui.dp(c, sizeDp)));
    return tile;
  }

  /** Buttons shrink a touch while pressed and spring back. */
  static void pressable(View v) {
    v.setOnTouchListener((view, e) -> {
      if (!motion()) return false;
      if (e.getAction() == MotionEvent.ACTION_DOWN) view.animate().scaleX(.97f).scaleY(.97f).setDuration(80).start();
      else if (e.getAction() == MotionEvent.ACTION_UP || e.getAction() == MotionEvent.ACTION_CANCEL)
        view.animate().scaleX(1f).scaleY(1f).setDuration(260).setInterpolator(new PathInterpolator(.3f, 1.3f, .5f, 1f)).start();
      return false; // let the click through
    });
  }

  static View build(Context c, Transfer t, Runnable onAccept, Runnable onDecline) {
    final List<ObjectAnimator> running = new ArrayList<>();
    LinearLayout card = Ui.col(c);
    card.setGravity(Gravity.CENTER_HORIZONTAL);
    GradientDrawable bg = new GradientDrawable(GradientDrawable.Orientation.TL_BR, new int[] { 0xFF1C2A46, Ui.CARD });
    bg.setCornerRadius(Ui.dp(c, 24));
    bg.setStroke(Ui.dp(c, 1), Ui.LINE);
    card.setBackground(bg);
    int pad = Ui.dp(c, 22);
    card.setPadding(pad, Ui.dp(c, 26), pad, pad);
    card.setClipChildren(false);
    card.setClipToPadding(false);

    // Who: the sender's device with two slow ripples.
    FrameLayout who = new FrameLayout(c);
    who.setClipChildren(false);
    int disc = Ui.dp(c, 64);
    for (int i = 0; i < 2; i++) {
      View wave = new View(c);
      GradientDrawable w = new GradientDrawable();
      w.setShape(GradientDrawable.OVAL);
      w.setStroke(Ui.dp(c, 1.5f), Ui.ACCENT2);
      wave.setBackground(w);
      wave.setAlpha(0f);
      who.addView(wave, new FrameLayout.LayoutParams(disc, disc, Gravity.CENTER));
      if (motion()) {
        ObjectAnimator a = ObjectAnimator.ofPropertyValuesHolder(wave,
            PropertyValuesHolder.ofFloat(View.SCALE_X, 1f, 1.65f), PropertyValuesHolder.ofFloat(View.SCALE_Y, 1f, 1.65f),
            PropertyValuesHolder.ofFloat(View.ALPHA, .55f, 0f));
        a.setDuration(2400);
        a.setStartDelay(500 + i * 1200L);
        a.setRepeatCount(ValueAnimator.INFINITE);
        a.setInterpolator(new DecelerateInterpolator(2f));
        running.add(a);
      }
    }
    // The sender's device picture (a Mac Studio, a ThinkPad, a Pixel...) on a round tile.
    FrameLayout face = new FrameLayout(c);
    Beam.Peer sender = t.beam.peer(t.peerId);
    if (sender == null) sender = new Beam.Peer(t.peerId, t.peerName, t.peerKind, null);
    android.widget.ImageView pic = new android.widget.ImageView(c);
    int res = Ui.deviceIcon(c, sender);
    if (res != 0) pic.setImageResource(res);
    pic.setScaleType(android.widget.ImageView.ScaleType.FIT_CENTER);
    face.addView(pic, new FrameLayout.LayoutParams((int) (disc * 0.78f), (int) (disc * 0.78f), Gravity.CENTER));
    GradientDrawable fg = new GradientDrawable(GradientDrawable.Orientation.TL_BR, new int[] { 0xFF2A3D63, 0xFF1F2C47 });
    fg.setShape(GradientDrawable.OVAL);
    fg.setStroke(Ui.dp(c, 1), t.paired ? 0xBF5CC8FF : 0x735CC8FF);
    face.setBackground(fg);
    face.setElevation(Ui.dp(c, 6));
    who.addView(face, new FrameLayout.LayoutParams(disc, disc, Gravity.CENTER));
    card.addView(who, Ui.lp(disc, disc));

    TextView name = Ui.text(c, t.peerName, 19, Ui.TEXT, true);
    name.setGravity(Gravity.CENTER);
    name.setMaxLines(2);
    name.setEllipsize(TextUtils.TruncateAt.END);
    card.addView(name, Ui.margins(c, -2, -2, 0, 14, 0, 0));
    TextView sub = Ui.text(c, "wants to send you", 14, Ui.DIM, false);
    card.addView(sub, Ui.margins(c, -2, -2, 0, 2, 0, 0));

    // What: one tile for the whole thing.
    List<Transfer.Item> items = t.items;
    String kind = itemsKind(items);
    Transfer.Item one = items.size() == 1 ? items.get(0) : null;
    String folder = topFolder(items);
    String title = one != null ? (one.text ? ("link".equals(kind) ? "A link" : "Some text") : one.name)
        : folder != null ? folder : t.describe();
    String meta = (t.total > 0 ? MainActivity.fmtSize(t.total) : "");
    String extra = one != null ? kindLabel(kind) : folder != null ? items.size() + (items.size() == 1 ? " file" : " files") : "";
    if (!extra.isEmpty()) meta = meta.isEmpty() ? extra : meta + " · " + extra;

    LinearLayout what = Ui.row(c);
    GradientDrawable wb = Ui.round(0x0BFFFFFF, Ui.dp(c, 14));
    wb.setStroke(Ui.dp(c, 1), Ui.LINE);
    what.setBackground(wb);
    int wp = Ui.dp(c, 13);
    what.setPadding(wp, wp, wp, wp);
    what.addView(glyphTile(c, kind, 44, 24, 12));
    LinearLayout wt = Ui.col(c);
    TextView wTitle = Ui.text(c, title, 15, Ui.TEXT, true);
    wTitle.setSingleLine(true);
    wTitle.setEllipsize(TextUtils.TruncateAt.MIDDLE);
    wt.addView(wTitle);
    if (!meta.isEmpty()) wt.addView(Ui.text(c, meta, 12.5f, Ui.DIM, false));
    what.addView(wt, Ui.margins(c, 0, -2, 13, 0, 0, 0));
    ((LinearLayout.LayoutParams) wt.getLayoutParams()).weight = 1;
    card.addView(what, Ui.margins(c, -1, -2, 0, 18, 0, 0));

    // Several things: the first few, each with its own glyph.
    if (one == null) {
      LinearLayout list = Ui.col(c);
      int n = Math.min(4, items.size());
      for (int i = 0; i < n; i++) {
        Transfer.Item it = items.get(i);
        String k = fileKind(it);
        LinearLayout r = Ui.row(c);
        r.addView(glyphTile(c, k, 26, 15, 8));
        String label = it.text ? kindLabel(k) : (it.path != null && !it.path.isEmpty() ? it.path + "/" + it.name : it.name);
        TextView nm = Ui.oneLine(Ui.text(c, label, 13.5f, Ui.TEXT, false));
        nm.setEllipsize(TextUtils.TruncateAt.MIDDLE);
        r.addView(nm, Ui.margins(c, 0, -2, 10, 0, 8, 0));
        ((LinearLayout.LayoutParams) nm.getLayoutParams()).weight = 1;
        if (!it.text) r.addView(Ui.text(c, MainActivity.fmtSize(it.size), 12.5f, Ui.DIM, false));
        list.addView(r, Ui.margins(c, -1, -2, 4, i == 0 ? 0 : 8, 4, 0));
      }
      if (items.size() > n) list.addView(Ui.text(c, "and " + (items.size() - n) + " more", 12.5f, Ui.DIM, false), Ui.margins(c, -2, -2, 40, 8, 0, 0));
      card.addView(list, Ui.margins(c, -1, -2, 0, 12, 0, 0));
    }

    TextView trust = Ui.text(c, t.paired ? "✓  One of your devices" : "Device " + Crypto.shortId(t.peerId) + " · not one of yours", 12.5f, t.paired ? Ui.GOOD : Ui.DIM, false);
    trust.setGravity(Gravity.CENTER);
    card.addView(trust, Ui.margins(c, -2, -2, 0, 14, 0, 0));

    // The answers: big, side by side. Accept is Beam blue with a soft glow; Decline is quiet.
    LinearLayout btns = Ui.row(c);
    btns.setClipChildren(false);
    android.widget.Button dec = Ui.button(c, "Decline", 0x0AFFFFFF, Ui.DIM, v -> onDecline.run());
    GradientDrawable db = Ui.round(0x0AFFFFFF, Ui.dp(c, 12));
    db.setStroke(Ui.dp(c, 1), Ui.LINE);
    dec.setBackground(db);
    android.widget.Button acc = Ui.button(c, "Accept", Ui.ACCENT, Color.WHITE, v -> onAccept.run());
    GradientDrawable ab = new GradientDrawable(GradientDrawable.Orientation.TL_BR, new int[] { Ui.ACCENT, 0xFF3F8BFF });
    ab.setCornerRadius(Ui.dp(c, 12));
    acc.setBackground(ab);
    acc.setElevation(Ui.dp(c, 4));
    acc.setOutlineSpotShadowColor(Ui.ACCENT);
    acc.setOutlineAmbientShadowColor(Ui.ACCENT);
    for (android.widget.Button b : new android.widget.Button[] { dec, acc }) {
      b.setTextSize(15);
      pressable(b);
    }
    btns.addView(dec, Ui.margins(c, 0, Ui.dp(c, 48), 0, 0, 6, 0));
    btns.addView(acc, Ui.margins(c, 0, Ui.dp(c, 48), 6, 0, 0, 0));
    ((LinearLayout.LayoutParams) dec.getLayoutParams()).weight = 1;
    ((LinearLayout.LayoutParams) acc.getLayoutParams()).weight = 1;
    card.addView(btns, Ui.margins(c, -1, -2, 0, 16, 0, 0));

    // Arrive piece by piece; start the ripple; stop it when the card goes.
    if (motion()) {
      for (int i = 0; i < card.getChildCount(); i++) {
        View v = card.getChildAt(i);
        if (i == 0) {
          v.setScaleX(.6f); v.setScaleY(.6f); v.setAlpha(0f);
          v.animate().scaleX(1f).scaleY(1f).alpha(1f).setStartDelay(40).setDuration(520)
              .setInterpolator(new PathInterpolator(.34f, 1.56f, .64f, 1f)).start();
        } else {
          v.setTranslationY(Ui.dp(c, 8)); v.setAlpha(0f);
          v.animate().translationY(0).alpha(1f).setStartDelay(60L + i * 40L).setDuration(420)
              .setInterpolator(new PathInterpolator(.22f, 1f, .36f, 1f)).start();
        }
      }
    }
    card.addOnAttachStateChangeListener(new View.OnAttachStateChangeListener() {
      @Override public void onViewAttachedToWindow(View v) { for (ObjectAnimator a : running) a.start(); }
      @Override public void onViewDetachedFromWindow(View v) { for (ObjectAnimator a : running) a.cancel(); }
    });

    FrameLayout outer = new FrameLayout(c);
    outer.setClipChildren(false);
    int m = Ui.dp(c, 8);
    outer.setPadding(m, m, m, m);
    outer.addView(card, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
    return outer;
  }
}
