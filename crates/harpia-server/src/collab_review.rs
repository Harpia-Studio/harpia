use axum::Json;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{Html, IntoResponse, Response};
use harpia_core::collab::CollabStoreError;
use harpia_protocol::{AnswerCollabDecisionParams, CollabAttachmentKind, CollabReviewContext};
use serde::Deserialize;

use crate::AppState;

pub(crate) const REVIEW_PAGE_CSP: &str = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; frame-src 'self'; img-src 'self' https: http: data:; media-src 'self' https: http: data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
pub(crate) const REVIEW_ARTIFACT_CSP: &str = "default-src 'none'; script-src 'unsafe-inline' blob:; style-src 'unsafe-inline'; img-src data: blob: https: http:; font-src data:; media-src data: blob: https: http:; connect-src 'none'; form-action 'none'; frame-src blob: data:; frame-ancestors 'self'";

pub(crate) const REVIEW_CLIENT_JS: &str = r#"(function() {
  var dataEl = document.getElementById('review-data');
  var ctx = JSON.parse((dataEl && dataEl.textContent) || '{}');
  var decision = ctx.decision || {};
  var mount = document.getElementById('decisionMount');
  var extra = document.getElementById('extraMedia');
  var noteEl = document.getElementById('senderNote');
  if (!mount || !extra) return;
  if (!ctx.message || !ctx.message.body || !ctx.message.body.trim()) {
    if (noteEl) noteEl.style.display = 'none';
  }

  function isSafeHttpUrl(url) {
    return typeof url === 'string' && /^https?:\/\//i.test(url.trim());
  }

  ((ctx.message && ctx.message.attachments) || []).forEach(function(att) {
    if (att.kind === 'html-artifact') return;
    if (att.kind === 'image' && (att.content || att.url)) {
      var img = document.createElement('img');
      img.src = att.content || att.url;
      img.alt = att.title || 'Image';
      extra.appendChild(img);
    } else if (att.kind === 'video' && (att.content || att.url)) {
      var v = document.createElement('video');
      v.controls = true;
      v.src = att.content || att.url;
      extra.appendChild(v);
    } else if (att.kind === 'link' && isSafeHttpUrl(att.url)) {
      var a = document.createElement('a');
      a.className = 'media-link';
      a.href = att.url;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.textContent = (att.title || att.url) + ' (' + att.url + ')';
      extra.appendChild(a);
    }
  });
  if (!extra.children.length && !document.getElementById('artifactFrame')) {
    var empty = document.createElement('div');
    empty.className = 'empty-stage';
    empty.textContent = 'Review the details on the right and choose a direction.';
    extra.appendChild(empty);
  }

  if (decision.status !== 'pending') {
    var chosen = decision.selectedOptionLabel || decision.customAnswer || decision.status || '';
    var box = document.createElement('div');
    box.className = 'status-banner';
    box.textContent = 'Decision recorded: ' + chosen + (decision.answeredByName ? ' by ' + decision.answeredByName : '') + (decision.comment ? ' - "' + decision.comment + '"' : '');
    mount.appendChild(box);
    return;
  }

  var selectedId = null;
  var optList = document.createElement('div');
  optList.className = 'options';
  (decision.options || []).forEach(function(opt) {
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'opt-btn';
    var lbl = document.createElement('span');
    lbl.className = 'opt-label';
    lbl.textContent = opt.label;
    btn.appendChild(lbl);
    if (opt.description) {
      var d = document.createElement('span');
      d.className = 'opt-desc';
      d.textContent = opt.description;
      btn.appendChild(d);
    }
    btn.addEventListener('click', function() {
      selectedId = opt.id;
      Array.prototype.forEach.call(optList.children, function(c) { c.classList.remove('selected'); });
      btn.classList.add('selected');
      var frame = document.getElementById('artifactFrame');
      if (frame && frame.contentWindow && opt.variantIndex) {
        frame.contentWindow.postMessage({ type: 'harpia:select-variant', variant: opt.variantIndex }, '*');
      }
    });
    optList.appendChild(btn);
  });
  mount.appendChild(optList);

  var whoField = document.createElement('label');
  whoField.className = 'field';
  whoField.textContent = 'Your name';
  var whoSelect = document.createElement('select');
  var members = (ctx.members || []).filter(function(m) { return !m.isSelf; });
  if (!members.length) members = ctx.members || [];
  members.forEach(function(m) {
    var o = document.createElement('option');
    o.value = m.id;
    o.textContent = m.name + (m.role ? ' (' + m.role + ')' : '');
    if ((decision.assignedMemberIds || []).indexOf(m.id) !== -1) o.selected = true;
    whoSelect.appendChild(o);
  });
  whoField.appendChild(whoSelect);
  mount.appendChild(whoField);

  var noteField = document.createElement('label');
  noteField.className = 'field';
  noteField.textContent = 'Optional note for the team / AI';
  var noteInput = document.createElement('textarea');
  noteInput.placeholder = 'Any tweaks or context to pass along...';
  noteField.appendChild(noteInput);
  mount.appendChild(noteField);

  var errEl = document.createElement('div');
  errEl.className = 'err-banner';
  errEl.style.display = 'none';
  mount.appendChild(errEl);

  var submitBtn = document.createElement('button');
  submitBtn.type = 'button';
  submitBtn.className = 'submit-btn';
  submitBtn.textContent = decision.autoResumeAgent ? 'Confirm Decision & Resume AI' : 'Confirm Decision';
  submitBtn.addEventListener('click', function() {
    if (!selectedId) {
      errEl.textContent = 'Please select an option first.';
      errEl.style.display = 'block';
      return;
    }
    errEl.style.display = 'none';
    submitBtn.disabled = true;
    submitBtn.textContent = 'Sending...';
    fetch('/api/collab/review/' + encodeURIComponent(decision.shareToken) + '/answer', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        selectedOptionId: selectedId,
        comment: noteInput.value.trim() || null,
        answeredByMemberId: whoSelect.value || null
      })
    }).then(function(r) {
      return r.json().then(function(data) { return { ok: r.ok, data: data }; });
    }).then(function(res) {
      if (!res.ok) {
        throw new Error((res.data && res.data.error) || 'Request failed');
      }
      mount.textContent = '';
      var done = document.createElement('div');
      done.className = 'status-banner';
      done.textContent = 'Decision sent: ' + ((res.data && (res.data.selectedOptionLabel || res.data.customAnswer)) || 'Recorded') + (decision.autoResumeAgent ? '. The waiting AI agent has been notified to continue.' : '. Your teammate has been notified.');
      mount.appendChild(done);
    }).catch(function(e) {
      errEl.textContent = (e && e.message) || 'Could not submit decision.';
      errEl.style.display = 'block';
      submitBtn.disabled = false;
      submitBtn.textContent = decision.autoResumeAgent ? 'Confirm Decision & Resume AI' : 'Confirm Decision';
    });
  });
  mount.appendChild(submitBtn);
})();
"#;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewAnswerPayload {
    pub selected_option_id: Option<String>,
    pub custom_answer: Option<String>,
    pub comment: Option<String>,
    pub answered_by_member_id: Option<String>,
    pub answered_by_name: Option<String>,
}

fn escape_html(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(ch),
        }
    }
    out
}

fn safe_json_for_script<T: serde::Serialize>(value: &T) -> Result<String, serde_json::Error> {
    let raw = serde_json::to_string(value)?;
    Ok(raw
        .replace('&', "\\u0026")
        .replace('<', "\\u003c")
        .replace('>', "\\u003e"))
}

fn percent_encode_path_segment(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(char::from(byte));
        } else {
            use std::fmt::Write;
            let _ = write!(&mut out, "%{byte:02X}");
        }
    }
    out
}

pub async fn review_script_handler() -> Response {
    (
        StatusCode::OK,
        [
            (
                header::CONTENT_TYPE,
                HeaderValue::from_static("application/javascript; charset=utf-8"),
            ),
            (header::CACHE_CONTROL, HeaderValue::from_static("no-store")),
        ],
        REVIEW_CLIENT_JS,
    )
        .into_response()
}

pub async fn review_artifact_handler(
    Path(token): Path<String>,
    State(state): State<AppState>,
) -> Response {
    let runtime = std::sync::Arc::clone(&state.runtime);
    let lookup = tokio::task::spawn_blocking(move || {
        runtime.collab().and_then(|s| {
            s.get_review_context_by_token(&token)
                .map_err(|e| e.to_string())
        })
    })
    .await;

    let ctx = match lookup {
        Ok(Ok(Some(ctx))) => ctx,
        Ok(Ok(None)) => return StatusCode::NOT_FOUND.into_response(),
        Ok(Err(_)) | Err(_) => return StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    };
    let Some(html_content) = ctx
        .message
        .attachments
        .iter()
        .find(|a| a.kind == CollabAttachmentKind::HtmlArtifact && a.content.is_some())
        .and_then(|a| a.content.as_deref())
    else {
        return StatusCode::NOT_FOUND.into_response();
    };

    let mut resp = Html(html_content.to_owned()).into_response();
    resp.headers_mut().insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static(REVIEW_ARTIFACT_CSP),
    );
    resp.headers_mut().insert(
        header::X_FRAME_OPTIONS,
        HeaderValue::from_static("SAMEORIGIN"),
    );
    resp.headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    resp
}

pub async fn review_page_handler(
    Path(token): Path<String>,
    State(state): State<AppState>,
) -> Response {
    let runtime = std::sync::Arc::clone(&state.runtime);
    let lookup = tokio::task::spawn_blocking(move || {
        runtime.collab().and_then(|s| {
            s.get_review_context_by_token(&token)
                .map_err(|e| e.to_string())
        })
    })
    .await;

    let ctx = match lookup {
        Ok(Ok(Some(ctx))) => ctx,
        Ok(Ok(None)) => {
            return (StatusCode::NOT_FOUND, Html(render_not_found_html())).into_response();
        }
        Ok(Err(_)) | Err(_) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                "failed to load collaboration review",
            )
                .into_response();
        }
    };

    let html = match render_review_html(&ctx) {
        Ok(h) => h,
        Err(_) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                "failed to render collaboration review",
            )
                .into_response();
        }
    };

    let mut resp = Html(html).into_response();
    resp.headers_mut().insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static(REVIEW_PAGE_CSP),
    );
    resp.headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    resp
}

pub async fn review_context_json_handler(
    headers: HeaderMap,
    Path(token): Path<String>,
    State(state): State<AppState>,
) -> Response {
    if let Err(forbidden) = crate::check_origin_header(&headers) {
        return forbidden;
    }
    let runtime = std::sync::Arc::clone(&state.runtime);
    let lookup = tokio::task::spawn_blocking(move || {
        runtime.collab().and_then(|s| {
            s.get_review_context_by_token(&token)
                .map_err(|e| e.to_string())
        })
    })
    .await;

    match lookup {
        Ok(Ok(Some(ctx))) => Json(ctx).into_response(),
        Ok(Ok(None)) => (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({ "error": "not found" })),
        )
            .into_response(),
        Ok(Err(err)) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": err })),
        )
            .into_response(),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": err.to_string() })),
        )
            .into_response(),
    }
}

pub async fn review_answer_handler(
    headers: HeaderMap,
    Path(token): Path<String>,
    State(state): State<AppState>,
    Json(payload): Json<ReviewAnswerPayload>,
) -> Response {
    if let Err(forbidden) = crate::check_origin_header(&headers) {
        return forbidden;
    }
    let runtime = std::sync::Arc::clone(&state.runtime);
    let result = tokio::task::spawn_blocking(move || {
        runtime.answer_collab_decision(AnswerCollabDecisionParams {
            decision_id: None,
            share_token: Some(token),
            selected_option_id: payload.selected_option_id,
            custom_answer: payload.custom_answer,
            comment: payload.comment,
            verdict: None,
            answered_by_member_id: payload.answered_by_member_id,
            answered_by_name: payload.answered_by_name,
            pq_signature_json: None,
            pq_signer_public_key_json: None,
        })
    })
    .await;

    match result {
        Ok(Ok(outcome)) => Json(outcome.decision).into_response(),
        Ok(Err(CollabStoreError::NotFound(msg))) => (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({ "error": msg })),
        )
            .into_response(),
        Ok(Err(CollabStoreError::Conflict(msg))) => (
            StatusCode::CONFLICT,
            Json(serde_json::json!({ "error": msg })),
        )
            .into_response(),
        Ok(Err(CollabStoreError::InvalidArg(msg))) => (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": msg })),
        )
            .into_response(),
        Ok(Err(err)) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": err.to_string() })),
        )
            .into_response(),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": err.to_string() })),
        )
            .into_response(),
    }
}

fn render_not_found_html() -> String {
    r#"<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Review Not Found - Harpia Studio</title>
<style>
  body { margin:0; min-height:100vh; display:grid; place-items:center; background:#0F1115; color:#F5F7FA; font-family:system-ui,-apple-system,sans-serif; }
  .card { max-width:420px; padding:28px; border-radius:14px; background:#161920; border:1px solid #262B36; text-align:center; }
  h1 { margin:0 0 8px; font-size:18px; }
  p { margin:0; color:#9AA4B2; font-size:14px; line-height:1.5; }
</style>
</head>
<body>
  <div class="card">
    <h1>Decision review not found</h1>
    <p>This collaboration link is invalid or the topic has been removed.</p>
  </div>
</body>
</html>"#
        .to_owned()
}

fn render_review_html(ctx: &CollabReviewContext) -> Result<String, serde_json::Error> {
    let title = escape_html(&ctx.topic.title);
    let sender = escape_html(&ctx.message.sender_name);
    let body = escape_html(&ctx.message.body);
    let question = escape_html(&ctx.decision.question);
    let has_primary_html = ctx
        .message
        .attachments
        .iter()
        .any(|a| a.kind == CollabAttachmentKind::HtmlArtifact && a.content.is_some());
    let iframe_block = if has_primary_html {
        let encoded_token = percent_encode_path_segment(&ctx.decision.share_token);
        format!(
            r#"<div class="artifact-stage"><iframe id="artifactFrame" sandbox="allow-scripts" src="/collab/review/{encoded_token}/artifact" title="Interactive UI Artifact"></iframe></div>"#
        )
    } else {
        String::new()
    };

    let ctx_json = safe_json_for_script(ctx)?;
    let page = format!(
        r##"<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>{title} - Harpia Studio Review</title>
<style>
  :root {{ --bg:#0F1115; --panel:#161921; --panel-2:#1D212C; --border:#272C38; --text:#F5F7FA; --muted:#98A2B3; --accent:#D9531E; --accent-soft:rgba(217,83,30,0.16); --ok:#10B981; }}
  * {{ box-sizing:border-box; }}
  body {{ margin:0; min-height:100vh; background:var(--bg); color:var(--text); font-family:Inter,system-ui,-apple-system,sans-serif; display:flex; flex-direction:column; }}
  header {{ display:flex; align-items:center; justify-content:space-between; gap:16px; padding:14px 20px; border-bottom:1px solid var(--border); background:var(--panel); }}
  .brand {{ display:flex; align-items:center; gap:10px; font-weight:600; font-size:14px; }}
  .dot {{ width:10px; height:10px; border-radius:999px; background:var(--accent); }}
  .meta {{ color:var(--muted); font-size:12px; }}
  main {{ flex:1; display:grid; grid-template-columns:minmax(0,1fr) 380px; min-height:0; }}
  @media (max-width: 960px) {{ main {{ grid-template-columns:1fr; }} }}
  .stage-col {{ display:flex; flex-direction:column; min-height:520px; border-right:1px solid var(--border); background:#0B0D11; }}
  .artifact-stage {{ flex:1; min-height:520px; display:flex; }}
  iframe {{ width:100%; height:100%; border:0; background:#0F1115; }}
  .empty-stage {{ padding:32px; color:var(--muted); font-size:14px; }}
  .side-col {{ padding:20px; display:flex; flex-direction:column; gap:16px; background:var(--panel); overflow:auto; }}
  .note {{ padding:12px 14px; border-radius:10px; background:var(--panel-2); border:1px solid var(--border); font-size:13px; line-height:1.5; white-space:pre-wrap; }}
  .question {{ font-size:16px; font-weight:600; margin:0; line-height:1.35; }}
  .options {{ display:flex; flex-direction:column; gap:8px; }}
  .opt-btn {{ width:100%; text-align:left; padding:12px 14px; border-radius:10px; border:1px solid var(--border); background:var(--panel-2); color:var(--text); cursor:pointer; transition:border-color .15s, background .15s; }}
  .opt-btn:hover {{ border-color:#4B5563; }}
  .opt-btn.selected {{ border-color:var(--accent); background:var(--accent-soft); }}
  .opt-label {{ font-weight:600; font-size:14px; display:block; }}
  .opt-desc {{ color:var(--muted); font-size:12px; margin-top:4px; display:block; }}
  label.field {{ display:flex; flex-direction:column; gap:6px; font-size:12px; color:var(--muted); }}
  input, select, textarea {{ width:100%; padding:10px 12px; border-radius:8px; border:1px solid var(--border); background:#0F1115; color:var(--text); font:inherit; font-size:13px; }}
  textarea {{ min-height:76px; resize:vertical; }}
  .submit-btn {{ padding:11px 16px; border-radius:9px; border:0; background:var(--accent); color:#fff; font-weight:600; font-size:14px; cursor:pointer; }}
  .submit-btn:disabled {{ opacity:.5; cursor:not-allowed; }}
  .status-banner {{ padding:12px 14px; border-radius:10px; border:1px solid rgba(16,185,129,.35); background:rgba(16,185,129,.12); color:#A7F3D0; font-size:13px; line-height:1.45; }}
  .err-banner {{ padding:10px 12px; border-radius:8px; background:rgba(220,38,38,.16); border:1px solid rgba(220,38,38,.4); color:#FCA5A5; font-size:12px; }}
  .media-list {{ display:flex; flex-direction:column; gap:10px; padding:16px; }}
  .media-list img, .media-list video {{ max-width:100%; border-radius:10px; border:1px solid var(--border); }}
  .media-link {{ display:inline-block; color:#F97316; text-decoration:none; font-size:13px; }}
</style>
</head>
<body>
  <header>
    <div class="brand"><span class="dot"></span><span>Harpia Studio</span><span class="meta">/ {title}</span></div>
    <div class="meta">Shared by {sender}</div>
  </header>
  <main>
    <section class="stage-col">
      {iframe_block}
      <div id="extraMedia" class="media-list"></div>
    </section>
    <aside class="side-col">
      <div class="note" id="senderNote">{body}</div>
      <h1 class="question">{question}</h1>
      <div id="decisionMount"></div>
    </aside>
  </main>
  <script id="review-data" type="application/json">{ctx_json}</script>
  <script src="/collab/review-client.js" defer></script>
</body>
</html>"##
    );
    Ok(page)
}
