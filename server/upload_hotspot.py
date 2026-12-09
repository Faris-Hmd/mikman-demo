import os
import sys
import pexpect
import shlex

def upload_hotspot(host, user, password, source_path=None):
    if not source_path:
        script_dir = os.path.dirname(os.path.abspath(__file__))
        source_path = os.path.join(script_dir, "hotspot")

    q_source = shlex.quote(source_path)
    q_user = shlex.quote(user)
    q_host = shlex.quote(host)

    # Command to run scp optimized for RouterOS 7 (-O forces legacy SCP mode avoiding SFTP timeouts, -C adds compression)
    cmd = f'scp -O -C -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o ConnectTimeout=10 -r {q_source} {q_user}@{q_host}:/'
    print(f"Running SCP upload to {user}@{host}...")
    
    child = pexpect.spawn(cmd, timeout=120)
    
    # Expect password prompt, fingerprint confirmation, permission denied, or EOF
    patterns = [
        pexpect.TIMEOUT,
        r'(?i)password:',
        r'(?i)are you sure you want to continue',
        r'(?i)permission denied',
        pexpect.EOF
    ]
    
    index = child.expect(patterns, timeout=12)
    
    if index == 0:
        print("\nTimeout waiting for password prompt.")
        return False
    elif index == 2:
        child.sendline('yes')
        idx2 = child.expect([pexpect.TIMEOUT, r'(?i)password:', pexpect.EOF], timeout=12)
        if idx2 == 1:
            child.sendline(password)
            child.expect(pexpect.EOF, timeout=120)
    elif index == 1:
        child.sendline(password)
        child.expect(pexpect.EOF, timeout=120)
    elif index == 3:
        print("\nPermission denied (incorrect SSH password).")
        return False
    
    child.close()
    
    print(f"\nExit status: {child.exitstatus}")
    if child.exitstatus == 0:
        print("Upload completed successfully!")
        return True
    else:
        print("Upload failed.")
        return False

if __name__ == '__main__':
    if len(sys.argv) < 4:
        print("Usage: python3 upload_hotspot.py <host> <user> <password> [source_path]")
        sys.exit(1)
    
    host = sys.argv[1]
    user = sys.argv[2]
    password = sys.argv[3]
    source_path = sys.argv[4] if len(sys.argv) > 4 else None
    
    success = upload_hotspot(host, user, password, source_path)
    sys.exit(0 if success else 1)
