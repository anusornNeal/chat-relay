#![cfg_attr(target_os = "windows", windows_subsystem = "windows")]
mod model;
mod transport;
slint::include_modules!();
use model::{App, Intent, Operation};
use serde_json::json;
use slint::{CloseRequestResponse, ComponentHandle};
use std::{cell::RefCell, sync::Arc, time::Duration};
use tokio::sync::{mpsc, watch};

thread_local! { static APP: RefCell<Option<App>> = const { RefCell::new(None) }; }
fn with_app(f: impl FnOnce(&mut App)) {
    APP.with(|cell| {
        if let Some(a) = cell.borrow_mut().as_mut() {
            f(a);
        }
    });
}
fn dispatch(f: impl FnOnce(&mut App) + Send + 'static) {
    let _ = slint::invoke_from_event_loop(move || with_app(f));
}
fn open(quit: bool) {
    with_app(|app| {
        app.drop_closed();
        if let Some(w) = &app.window {
            let _ = w.show();
            if quit {
                w.set_confirm_quit(true);
            }
            return;
        }
        let Ok(w) = RelayWindow::new() else {
            return;
        };
        w.on_refresh(|| with_app(|a| a.refresh()));
        w.on_overview(|| with_app(|a| a.overview()));
        w.on_select_session(|id| with_app(|a| a.select(id.to_string())));
        w.on_select_tab(|tab| with_app(|a| a.tab(tab)));
        w.on_row_clicked(|id| with_app(|a| a.row(id.as_str())));
        w.on_editor_file(|id| with_app(|a| a.editor_file(id.as_str())));
        w.on_close_editor(|| with_app(|a| a.close_editor()));
        w.on_session_search(|q| {
            with_app(|a| {
                a.session_search = q.to_string();
                a.render();
            })
        });
        w.on_activity_search(|q| {
            with_app(|a| {
                a.activity_search = q.to_string();
                a.render();
            })
        });
        w.on_filter_issues(|value| {
            with_app(|a| {
                a.issues_only = value;
                a.render();
            })
        });
        w.on_page(|direction| with_app(|a| a.page(direction)));
        w.on_select_job(|index| with_app(|a| a.job(index)));
        w.on_read_more(|| with_app(|a| a.output()));
        w.on_show_details(|| with_app(|a| a.details()));
        w.on_clear_details(|| {
            with_app(|a| {
                a.clear_details();
                a.render();
            })
        });
        w.on_quit_agent(|| with_app(|a| a.quit()));
        w.window().on_close_requested(|| {
            // Drop the component after the close event has returned; the tray and
            // subscription remain. Old read responses cannot enter a new view.
            with_app(|a| a.close());
            let _ = slint::invoke_from_event_loop(|| with_app(|a| a.drop_closed()));
            CloseRequestResponse::HideWindow
        });
        w.set_confirm_quit(quit);
        if w.show().is_err() {
            return;
        }
        app.window = Some(w);
        app.closed = false;
        app.refresh();
    });
}
async fn serve(
    bootstrap: Arc<transport::Bootstrap>,
    mut intents: watch::Receiver<Option<Intent>>,
    mut quits: mpsc::Receiver<()>,
) {
    let subscription = bootstrap.clone();
    tokio::spawn(async move {
        let mut backoff = 250;
        loop {
            let now = std::time::Instant::now();
            let result = transport::subscribe(&subscription, |event| {
                if event == transport::Event::Open {
                    let _ = slint::invoke_from_event_loop(|| open(false));
                } else {
                    dispatch(move |a| a.event(event));
                }
            })
            .await;
            let _ = result;
            dispatch(|a| a.disconnected());
            if now.elapsed() > Duration::from_secs(10) {
                backoff = 250;
            }
            tokio::time::sleep(Duration::from_millis(backoff)).await;
            backoff = (backoff * 2).min(30000);
        }
    });
    let quit_bootstrap = bootstrap.clone();
    tokio::spawn(async move {
        while quits.recv().await.is_some() {
            match transport::command(&quit_bootstrap, "agent.quit", json!({"confirmed":true})).await
            {
                Ok(v) if v["acknowledged"] == true => {
                    let _ = slint::invoke_from_event_loop(|| {
                        let _ = slint::quit_event_loop();
                    });
                    break;
                }
                _ => dispatch(|a| {
                    a.quit_failed();
                }),
            }
        }
    });
    loop {
        if intents.changed().await.is_err() {
            break;
        }
        loop {
            let current = intents.borrow_and_update().clone();
            let Some(intent) = current else {
                break;
            };
            let result = tokio::select! {
                biased;
                changed = intents.changed() => { if changed.is_err() { return; } continue; }
                result = async {
                    match &intent.operation {
                        Operation::Snapshot { selected, after } => transport::snapshot(&bootstrap, json!({"selectedId": selected.as_deref(), "after": after})).await,
                        Operation::Command { action, input } => transport::command(&bootstrap, action, input.clone()).await,
                    }
                } => result,
            };
            dispatch(move |a| a.result(intent, result));
            break;
        }
    }
}
fn main() -> Result<(), Box<dyn std::error::Error>> {
    // Select only the CPU renderer, independently of machine/user overrides.
    slint::BackendSelector::new()
        .backend_name("winit".into())
        .renderer_name("skia-software".into())
        .select()?;
    let bootstrap = transport::bootstrap().ok().map(Arc::new);
    let (tx, rx) = watch::channel(None);
    let (quit_tx, quit_rx) = mpsc::channel(1);
    APP.with(|a| *a.borrow_mut() = Some(App::new(tx, quit_tx)));
    let tray = RelayTray::new()?;
    tray.on_open(|| open(false));
    tray.on_quit_agent(|| open(true));
    tray.show()?;
    if let Some(b) = bootstrap {
        std::thread::spawn(move || {
            if let Ok(rt) = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
            {
                rt.block_on(serve(b, rx, quit_rx));
            }
        });
    } else {
        with_app(|a| a.host_missing = true);
    }
    open(false);
    slint::run_event_loop()?;
    Ok(())
}
