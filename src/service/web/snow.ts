export function setup_snow(button: HTMLButtonElement, bar: HTMLElement): void {
    const reduced_motion = matchMedia('(prefers-reduced-motion: reduce)');
    let preference: boolean | undefined;
    try {
        const saved = localStorage.getItem('tpbt.snow');
        if (saved !== null) { preference = saved === 'on'; }
    } catch { /* Storage may be disabled. */ }

    // Sample the snow height across the bar so it stays anchored through layout changes.
    const cover = new Float32Array(321);
    let stop: (() => void) | undefined;
    function update() {
        const enabled = preference ?? !reduced_motion.matches;
        button.setAttribute('aria-pressed', String(enabled));
        button.title = enabled ? '关闭飘雪' : '开启飘雪';
        if (enabled && !document.hidden) {
            stop ??= start_snow(bar, cover);
        } else {
            stop?.();
            stop = undefined;
            if (!enabled) { cover.fill(0); }
        }
    }
    button.addEventListener('click', () => {
        preference = button.getAttribute('aria-pressed') !== 'true';
        try { localStorage.setItem('tpbt.snow', preference ? 'on' : 'off'); } catch { /* Keep the choice for this page. */ }
        update();
    });
    reduced_motion.addEventListener('change', update);
    document.addEventListener('visibilitychange', update);
    update();
}

const max_height = 10;
const sweep_seconds = 0.8;

function next_gust(start: number) {
    return {
        start,
        duration: 3.5 + Math.random() * 1.5,
        speed: (Math.random() < 0.5 ? -1 : 1) * (170 + Math.random() * 60),
    };
}

function settle(cover: Float32Array, center: number, spacing: number) {
    const radius = (12 + Math.random() * 14) / spacing;
    const amount = 1.2 + Math.random() * 1.2;
    const end = Math.min(cover.length - 2, Math.floor(center + radius));
    for (let i = Math.max(1, Math.ceil(center - radius)); i <= end; i++) {
        const weight = (1 + Math.cos(Math.PI * (i - center) / radius)) / 2;
        cover[i] += amount * weight * (1 - cover[i] / max_height);
    }
}

function start_snow(bar: HTMLElement, cover: Float32Array) {
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d');
    if (!context) { return; }
    canvas.className = 'snowfall';
    canvas.setAttribute('aria-hidden', 'true');
    document.body.append(canvas);
    const style = getComputedStyle(canvas);

    // Normalized positions keep the same flakes in view when a mobile toolbar resizes the page.
    const flakes: { x: number; y: number; depth: number; phase: number; landed: boolean }[] = [];
    let width: number, height: number;
    const resize = () => {
        width = canvas.clientWidth;
        height = canvas.clientHeight;
        const scale = Math.min(devicePixelRatio, 2, Math.sqrt(4_000_000 / (width * height)));
        canvas.width = Math.round(width * scale);
        canvas.height = Math.round(height * scale);
        context.scale(scale, scale);
        const count = Math.min(600, Math.round(width * height / 3600));
        while (flakes.length < count) {
            flakes.push({ x: Math.random(), y: Math.random(), depth: Math.random(), phase: Math.random() * 2 * Math.PI, landed: false });
        }
        flakes.length = count;
    };
    resize();
    window.addEventListener('resize', resize);

    // The nearest flakes are out of focus. Reuse one soft edge without blurring the entire canvas.
    const soft = context.createRadialGradient(0, 0, 0, 0, 0, 1);
    soft.addColorStop(0, '#9ab7d8');
    soft.addColorStop(1, 'rgba(154, 183, 216, 0)');
    const snow = context.createLinearGradient(0, 0, 0, -6);
    snow.addColorStop(0, '#b6cde4');
    snow.addColorStop(0.35, '#e4f2ff');
    snow.addColorStop(1, '#fff');
    let last = performance.now();
    let time = 0;
    let gust = next_gust(4 + Math.random() * 4);
    let frame: number;
    const draw = (now: number) => {
        const dt = Math.max(0, Math.min(0.05, (now - last) / 1000));
        last = now;
        time += dt;
        if (time > gust.start + gust.duration + sweep_seconds) {
            gust = next_gust(time + 10 + Math.random() * 12);
        }
        const wind = 8 + 5 * Math.sin(time * 0.38);
        const edge = bar.getBoundingClientRect();
        // Keep the 2px focus outline and its 2px offset clear of snow.
        const top = edge.top - (bar.matches(':focus-within') ? 4 : 0);
        const spacing = edge.width / (cover.length - 1);
        const visible = edge.width > 0 && top > 0 && top <= height + max_height;
        context.clearRect(0, 0, width, height);
        context.fillStyle = style.color;
        for (const flake of flakes) {
            const { depth, phase } = flake;
            let fall = (16 + depth * 60) * dt;
            let drift = wind + 10 * Math.sin(phase + time * (0.6 + depth));
            // The gust reaches the upper flakes first and eases in and out at each height.
            const progress = (time - gust.start - flake.y * sweep_seconds) / gust.duration;
            if (progress > 0 && progress < 1 && !flake.landed) {
                const strength = Math.sin(Math.PI * progress) ** 2;
                // Nearby flakes share an eddy, with a little independent flutter.
                const shear = Math.sin(14 * flake.y + 2 * time);
                const lift = Math.cos(4 * Math.PI * flake.x + 2 * time);
                const flutter = Math.sin(phase + time * (2.7 + depth));
                drift += gust.speed * strength * (0.45 + 0.8 * depth) * (1 + 0.2 * shear + 0.1 * flutter);
                fall *= 1 - strength * (0.5 + 0.45 * lift + 0.25 * flutter);
            }
            flake.y += fall / (height + 16);
            if (flake.y > 1) { flake.y -= 1; flake.x = Math.random(); flake.landed = false; }
            if (flake.landed) { continue; }
            flake.x = (flake.x + drift * dt / (width + 16) + 1) % 1;
            const x = flake.x * (width + 16) - 8;
            const y = flake.y * (height + 16) - 8;
            // Only mid-distance flakes land. The others drift in front of or behind the bar.
            if (visible && depth > 0.38 && depth < 0.8 && x >= edge.left && x < edge.right) {
                const center = (x - edge.left) / spacing;
                const surface = top - cover[Math.round(center)];
                if (y >= surface && y - fall < surface) {
                    settle(cover, center, spacing);
                    flake.landed = true;
                    continue;
                }
            }
            if (depth > 0.9) {
                const radius = 5 + (depth - 0.9) * 30;
                context.save();
                context.translate(x, y);
                context.scale(radius, radius);
                context.globalAlpha = 0.1;
                context.fillStyle = soft;
                context.fillRect(-1, -1, 2, 2);
                context.restore();
            } else {
                context.globalAlpha = 0.38 + depth * 0.18;
                context.beginPath();
                context.arc(x, y, 0.3 + depth * 0.85, 0, 2 * Math.PI);
                context.fill();
            }
        }
        if (visible) {
            context.save();
            context.translate(edge.left, top);
            context.globalAlpha = 1;
            context.fillStyle = snow;
            context.strokeStyle = 'rgba(136, 172, 207, 0.6)';
            context.lineWidth = 0.8;
            context.beginPath();
            context.moveTo(0, 0);
            for (let i = 1; i < cover.length; i++) {
                // Slow melting keeps the ridge uneven even after a long snowfall.
                cover[i] *= 1 - dt * 0.015;
                if (cover[i] || cover[i - 1]) { context.lineTo(i * spacing, -cover[i]); }
                else { context.moveTo(i * spacing, 0); }
            }
            context.fill();
            context.stroke();
            context.restore();
        }
        frame = requestAnimationFrame(draw);
    };
    frame = requestAnimationFrame(draw);
    return () => {
        cancelAnimationFrame(frame);
        window.removeEventListener('resize', resize);
        canvas.remove();
    };
}
