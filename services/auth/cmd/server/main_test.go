package main

import (
	"testing"

	"github.com/gin-gonic/gin"
)

func TestConfigureGinMode_DefaultsToRelease(t *testing.T) {
	t.Setenv("GIN_MODE", "")
	defer gin.SetMode(gin.TestMode)

	mode := configureGinMode()
	if mode != gin.ReleaseMode {
		t.Fatalf("expected mode %q, got %q", gin.ReleaseMode, mode)
	}
	if gin.Mode() != gin.ReleaseMode {
		t.Fatalf("expected gin.Mode() %q, got %q", gin.ReleaseMode, gin.Mode())
	}
}

func TestConfigureGinMode_RespectsEnv(t *testing.T) {
	t.Setenv("GIN_MODE", gin.DebugMode)
	defer gin.SetMode(gin.TestMode)

	mode := configureGinMode()
	if mode != gin.DebugMode {
		t.Fatalf("expected mode %q, got %q", gin.DebugMode, mode)
	}
	if gin.Mode() != gin.DebugMode {
		t.Fatalf("expected gin.Mode() %q, got %q", gin.DebugMode, gin.Mode())
	}
}
