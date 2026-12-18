package main

import (
	"context"
	"database/sql"
	"log"
	"net/http"
	"os"
	"time"

	"github.com/gagan-devv/codelink/services/auth/internal/config"
	authcrypto "github.com/gagan-devv/codelink/services/auth/internal/crypto"
	"github.com/gagan-devv/codelink/services/auth/internal/db"
	"github.com/gagan-devv/codelink/services/auth/internal/handlers"
	"github.com/gagan-devv/codelink/services/auth/internal/middleware"
	"github.com/gagan-devv/codelink/services/auth/internal/repository"
	"github.com/gin-gonic/gin"
	_ "github.com/jackc/pgx/v5/stdlib"
	"github.com/joho/godotenv"
	"github.com/pressly/goose/v3"
)

func main() {
	ctx := context.Background()

	if err := godotenv.Load("../../infra/.env"); err != nil {
		log.Println("no .env file found, reading from environment")
	}
	cfg, err := config.Load()
	if err != nil {
		log.Fatalf("config: %v", err)
	}

	// Databases
	pgPool, err := db.NewPostgresPool(ctx, cfg.PostgresURL)
	if err != nil {
		log.Fatalf("postgres: %v", err)
	}
	defer pgPool.Close()

	redisClient, err := db.NewRedisClient(ctx, cfg.RedisURL)
	if err != nil {
		log.Fatalf("redis: %v", err)
	}
	defer redisClient.Close()

	// Migrations
	sqlDB, err := sql.Open("pgx", cfg.PostgresURL)
	if err != nil {
		log.Fatalf("sql.Opn: %v", err)
	}
	defer sqlDB.Close()

	goose.SetBaseFS(db.MigrationsFS)
	if err := goose.SetDialect("postgres"); err != nil {
		log.Fatalf("goose dialect: %v", err)
	}
	if err := goose.Up(sqlDB, "migrations"); err != nil {
		log.Fatalf("migrations: %v", err)
	}
	log.Println("migrations: up to date")

	// JWT Signer
	signer, err := authcrypto.NewJWTSigner(cfg.JWTPrivateKeyPEM, cfg.JWTIssuer)
	if err != nil {
		log.Fatalf("jwt signer: %v", err)
	}

	// Repositories
	laptopRepo := repository.NewLaptopRepository(pgPool)
	sessionRepo := repository.NewSessionRepository(pgPool, redisClient)

	// Trusted proxies & rate limiters
	trustedCIDRs := cfg.TrustedProxies
	if len(trustedCIDRs) == 0 {
		trustedCIDRs = middleware.DefaultTrustedProxyCIDRs
	}
	trustedProxies := middleware.ParseTrustedProxies(trustedCIDRs)

	// Handlers
	laptopHandler := handlers.NewLaptopHandler(laptopRepo)
	laptopHandler.SetTrustedProxies(trustedProxies)
	sessionHandler := handlers.NewSessionHandler(sessionRepo, signer, cfg)

	preAuthLimiter := middleware.NewRateLimiter(300, time.Minute, 10000, trustedProxies)
	registerLimiter := middleware.NewRateLimiter(10, time.Minute, 10000, trustedProxies)
	joinLimiter := middleware.NewRateLimiter(30, time.Minute, 10000, trustedProxies)
	authedLimiter := middleware.NewRateLimiter(60, time.Minute, 10000, trustedProxies)

	// Router
	configureGinMode()
	r := gin.New()
	if err := r.SetTrustedProxies(trustedCIDRs); err != nil {
		log.Fatalf("trusted proxies: %v", err)
	}
	r.Use(gin.Recovery())
	r.Use(middleware.RequestLogger())
	r.Use(middleware.CORS(cfg.AllowedOrigins))
	r.GET("/healthz", func(c *gin.Context) { c.Status(http.StatusOK) })

	v1 := r.Group("/v1")

	v1.POST("/laptops/register", registerLimiter.Middleware(), laptopHandler.Register)

	sessions := v1.Group("/sessions")
	{
		sessions.POST("/:id/join", joinLimiter.Middleware(), sessionHandler.Join)

		authed := sessions.Group("",
			preAuthLimiter.Middleware(),
			middleware.LaptopAuth(laptopRepo, middleware.NewRedisNonceStore(redisClient)),
			authedLimiter.MiddlewareByKey(func(c *gin.Context) string {
				return c.GetString("laptopID")
			}),
		)
		authed.POST("", sessionHandler.Create)
		authed.GET("/:id/status", sessionHandler.Status)
		authed.POST("/:id/companion-token", sessionHandler.CompanionToken)
		authed.DELETE("/:id", sessionHandler.Revoke)
	}

	// Server
	addr := ":" + cfg.Port
	log.Printf("auth service listening on %s", addr)
	if err := http.ListenAndServe(addr, r); err != nil {
		log.Fatalf("server: %v", err)
	}
}

func configureGinMode() string {
	mode := os.Getenv("GIN_MODE")
	if mode == "" {
		mode = gin.ReleaseMode
	}
	gin.SetMode(mode)
	return mode
}
