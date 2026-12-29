use tauri::utils::config::WindowConfig;

// WebView2 sizes use logical pixels. Work areas from Windows include the monitor
// offset but exclude the taskbar, even if it is docked on the left or at the top.
pub(super) fn fit(
    config: &mut WindowConfig,
    left: i32,
    top: i32,
    width: u32,
    height: u32,
    scale: f64,
) {
    if !scale.is_finite() || scale <= 0.0 || width == 0 || height == 0 {
        return;
    }
    let axis = |origin: i32, extent: u32, target: f64, minimum: Option<f64>| {
        let room = (f64::from(extent) / scale).floor().max(1.);
        let min = minimum.map(|n| n.min(room));
        // Keep a little breathing space on small screens, but never make the
        // usable window smaller than the configured minimum to do so.
        let size = target.min(room - 24.).max(min.unwrap_or(1.));
        let position = (f64::from(origin) / scale + (room - size) / 2.).ceil();
        (Some(position), size, min)
    };
    (config.x, config.width, config.min_width) = axis(left, width, config.width, config.min_width);
    (config.y, config.height, config.min_height) =
        axis(top, height, config.height, config.min_height);
    config.center = false;
}

#[cfg(test)]
mod tests {
    use super::*;
    fn config() -> WindowConfig {
        WindowConfig {
            width: 1320.,
            height: 860.,
            min_width: Some(940.),
            min_height: Some(640.),
            center: true,
            ..Default::default()
        }
    }
    #[test]
    fn respects_work_area_and_dpi() {
        for (w, h, scale) in [
            (1920, 1008, 1.5),
            (1300, 768, 1.5),
            (1366, 728, 1.25),
            (1920, 984, 2.),
            (2560, 1368, 1.5),
        ] {
            let mut c = config();
            fit(&mut c, -1184, 48, w, h, scale);
            for (pos, size, min, origin, limit) in [
                (c.x, c.width, c.min_width, -1184., w),
                (c.y, c.height, c.min_height, 48., h),
            ] {
                assert!(size >= min.unwrap());
                assert!(pos.unwrap() * scale >= origin - 1.);
                assert!((pos.unwrap() + size) * scale <= origin + f64::from(limit) + 1.);
            }
        }
    }
    #[test]
    fn keeps_full_size_on_large_monitor_and_falls_back_on_invalid_data() {
        let mut c = config();
        fit(&mut c, 0, 0, 1024, 0, 0.);
        assert!(c.center && c.x.is_none());
        fit(&mut c, 0, 0, 2560, 1376, 1.5);
        assert_eq!((c.width, c.height), (1320., 860.));
        assert_eq!((c.min_width, c.min_height), (Some(940.), Some(640.)));
        assert!(!c.center);
    }
}
