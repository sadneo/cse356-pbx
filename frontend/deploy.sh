# Run from the repository root via: nix run path:.#deploy
: "${VM:?Set VM to the SSH destination, e.g. root@203.0.113.10}"
: "${IMAGE_REPOSITORY:?Set IMAGE_REPOSITORY, e.g. ghcr.io/your-user/cse356-frontend}"

archive=$(nix build path:.#frontend-image --no-link --print-out-paths)
tag=${archive##*/}
tag=${tag%%-*}
export FRONTEND_IMAGE="$IMAGE_REPOSITORY:$tag"

skopeo copy "docker-archive:$archive" "docker://$FRONTEND_IMAGE"
envsubst "\$FRONTEND_IMAGE" < k3s/frontend.yaml |
  ssh "$VM" 'k3s kubectl apply -f -'
ssh "$VM" 'k3s kubectl rollout status deployment/frontend --timeout=180s'
echo "Deployed $FRONTEND_IMAGE"
