package checks

import (
	"context"
	"strconv"
	"time"

	"pk95uptime/internal/model"
)

func checkTCP(ctx context.Context, config model.MonitorConfig, timeout time.Duration) model.CheckResult {
	start := time.Now()
	return withDeadline(ctx, timeout, func(ctx context.Context) model.CheckResult {
		conn, err := dial(ctx, config.Host, strconv.FormatInt(config.Port, 10))
		if err != nil {
			return failure(describe(err), nil, nil)
		}
		latency := elapsed(start)
		_ = conn.Close()
		return up("Verbindung hergestellt", latency, nil)
	})
}
